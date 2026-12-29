import {LambdaInterface} from "@aws-lambda-powertools/commons";
import {Logger} from "@aws-lambda-powertools/logger";
import {
    DeleteItemCommand,
    DynamoDBClient,
    PutItemCommand,
    QueryCommand,
    UpdateItemCommand
} from "@aws-sdk/client-dynamodb";
import {APIGatewayEvent} from "aws-lambda";
import * as AWS from 'aws-sdk';
import {cleanText, isId, LIMITS} from "../../../shared/limits";

const logger = new Logger();
const dynamodbClient = new DynamoDBClient();

const connectionsTable = process.env.ConnectionTable;
const roomTable = process.env.RoomTable;
const voteTable = process.env.VoteTable;
const jiraTable = process.env.JiraTable;

const apiGateway = new AWS.ApiGatewayManagementApi({
    endpoint: process.env.ApiId + ".execute-api." + process.env.AWS_REGION + ".amazonaws.com/production"
});

export class DefaultHandler implements LambdaInterface {
    public async handler(event: APIGatewayEvent): Promise<{ statusCode: number }> {
        logger.info("Entry handler")
        try {
            const connectionId = event.requestContext.connectionId;
            const body = JSON.parse(event.body);
            const action = body.action;
            const roomId = body.roomId;

            // Keeps the connection from idling out. The reply lets the client tell a live connection from a dead one.
            if (action === 'heartbeat') {
                await send(connectionId, "pong", {});
                return { statusCode: 200 }
            }

            logger.info("Request received", connectionId, body)

            if (!isId(roomId) || !isId(body.userId ?? "none")) {
                logger.error("Rejected a request with an invalid id");
                return { statusCode: 400 }
            }

            if (action === 'join') {
                await handleUserJoin(cleanText(body.displayName, LIMITS.name) || "Guest", roomId, connectionId, body.userId, body.sittingOut === true);
                return { statusCode: 200 }
            }

            const connections = await getRoomConnections(roomId);

            // The sender believes they are in the room, so ignoring them would leave them stuck.
            if (!connections.some(c => c.connectionId.S == connectionId)) {
                logger.info(connectionId + " is not part of room " + roomId);
                await send(connectionId, "rejoin", {});
                return { statusCode: 200 }
            }

            switch (action) {
                case 'card': {
                    const ticket = cleanText(body.name, LIMITS.ticket);
                    if (ticket) await handleSetCard(roomId, connections, ticket);
                    break;
                }
                case 'vote':
                    await handleVote(body.vote, connections, roomId, body.userId);
                    break;
                case 'show':
                    await showVotes(roomId, connections);
                    break;
                case 'sit-out':
                    await handleSitOut(roomId, connections, body.userId, body.sittingOut === true);
                    break;
                case 'jira':
                    await jira(roomId, cleanText(body.jql, LIMITS.jql), body.userId, connectionId);
                    break;
                default:
                    logger.error("Unknown event " + action);
            }

            return { statusCode: 200 }
        } catch (error: unknown) {
            if(error instanceof Error) {
                logger.error("Handler failed: " + error.message);
            }
            return { statusCode: 500 }
        }
    }
}


async function jira(roomId, jql, userId, connectionId) {
    logger.info("Entry jira, roomId=" + roomId + " jql=" + jql + ", userId=" + userId)
    // Only the person who asked gets an answer: ticket titles may be private to them.
    const fail = (error: string) => send(connectionId, "jira", { items: [], error });

    const query = await dynamodbClient.send(new QueryCommand({
        TableName: jiraTable,
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
            ':userId': {
                S: userId
            },
        },
    }));

    // Jira is linked to one room at a time.
    if (!query.Items?.length || query.Items[0].roomId.S != roomId) {
        logger.info("No Jira tokens found for this room")
        await fail("Jira is not linked to this room. Sign in to Jira again.");
        return;
    }

    const accessToken = query.Items[0].accessToken.S;
    const cloudId = query.Items[0].cloudId.S;

    // This endpoint only returns ids unless the fields are named.
    const params = new URLSearchParams({ jql, fields: "key,summary", maxResults: "100" });
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/search/jql?${params}`

    try {
        const result = await fetch(url, {
            method: "GET",
            headers: {
                "Authorization": "Bearer " + accessToken,
                "Accept": "application/json"
            }
        })

        if (result.status === 401 || result.status === 403) {
            await fail("Your Jira sign-in has expired. Sign in to Jira again.");
            return;
        }

        const json = await result.json();

        if (!result.ok) {
            logger.error("Jira search failed with " + result.status + ": " + JSON.stringify(json))
            await fail(json.errorMessages?.join(" ") || "Jira could not run that query.");
            return;
        }

        await send(connectionId, "jira", {
            items: json.issues?.map(issue => ({
                key: issue.key,
                summary: issue.fields.summary
            })) ?? []
        });
    } catch (err) {
        logger.error("Jira search failed: " + err.message)
        await fail("Jira could not be reached. Try again.");
    }
}

async function getVotedUsers(roomId: string): Promise<string[]> {
    logger.info("Entry getVotedUsers, roomId = " + roomId)
    const votes = await getVotes(roomId);
    logger.info("We have votes...")
    return votes.Items.map((item: any) => item.connectionId.S) ?? [];
}

async function handleSetCard(roomId: string, connections: any, name: string) {
    logger.info("Entry handleSetCard")
    // Clear the last round before announcing the next, or a quick vote is deleted with the old ones.
    await resetVotes(roomId)
    await dynamodbClient.send(new UpdateItemCommand({
        TableName: roomTable,
        Key: {
            roomId: { S: roomId },
        },
        UpdateExpression: "SET ticketName = :name REMOVE revealed",
        ConditionExpression: "attribute_exists(roomId)",
        ExpressionAttributeValues: {
            ":name": { S: name },
        },
    }));

    await broadcast("card", {
        name: name
    }, connections);
}

async function showVotes(roomId: string, connections: any) {
    logger.info("Entry showVotes, roomId=" + roomId)
    const room = (await getRoom(roomId)).Items?.[0];
    if (room?.revealed) {
        // Already turned over, for example by a double click. There are no votes left to count.
        await broadcast("show", JSON.parse(room.revealed.S), connections);
        return;
    }

    const votes = await getVotes(roomId);
    const result = votes.Items.map(item => ({
        userId: item.connectionId.S,
        vote: item.vote.S,
    }));

    // Kept with the room, so that someone who joins or refreshes now sees the results too.
    await dynamodbClient.send(new UpdateItemCommand({
        TableName: roomTable,
        Key: {
            roomId: { S: roomId },
        },
        UpdateExpression: "SET revealed = :revealed",
        ConditionExpression: "attribute_exists(roomId)",
        ExpressionAttributeValues: {
            ":revealed": { S: JSON.stringify(result) },
        },
    }));

    await resetVotes(roomId);
    await broadcast("show", result, connections);
}

async function resetVotes(roomId: string) {
    logger.info("Entry resetVotes");

    const queryResult = await dynamodbClient.send(new QueryCommand({
        TableName: voteTable,
        ConsistentRead: true,
        KeyConditionExpression: "roomId = :roomId",
        ExpressionAttributeValues: {
            ":roomId": { S: roomId },
        },
    }));

    await Promise.all((queryResult.Items ?? []).map(item =>
        dynamodbClient.send(new DeleteItemCommand({
            TableName: voteTable,
            Key: {
                roomId: { S: roomId },
                connectionId: { S: item.connectionId.S },
            },
        }))
    ));

    logger.info("Deleted all votes for roomId:", roomId);
}


async function handleVote(vote: string, connections: any, roomId: string, userId: string) {
    logger.info("Entry handleVote")
    const room = (await getRoom(roomId)).Items?.[0];
    if (!room || room.revealed) {
        // Sent just as the cards were turned over, so it is too late to count.
        logger.info("Voting is closed in room " + roomId);
        return;
    }
    if (!room.cards.L.some(card => card.S === vote)) {
        logger.error("Rejected a vote that is not one of the room's cards");
        return;
    }

    await dynamodbClient.send(new PutItemCommand({
        TableName: voteTable,
        Item: {
            roomId: {
                S: roomId
            },
            connectionId: {
                S: userId
            },
            vote: {
                S: vote
            },
            ttl: {
                N: getTTL()
            }
        }
    }));

    await broadcast("vote", { userId: userId }, connections);
}

/** Someone who sits out watches without voting, so any vote they had cast is withdrawn. */
async function handleSitOut(roomId: string, connections: any, userId: string, sittingOut: boolean) {
    logger.info("Entry handleSitOut")

    // They may have the room open in more than one tab.
    for (const connection of connections.filter(c => c.userId.S == userId)) {
        try {
            await dynamodbClient.send(new UpdateItemCommand({
                TableName: connectionsTable,
                Key: {
                    roomId: { S: roomId },
                    connectionId: { S: connection.connectionId.S },
                },
                UpdateExpression: "SET sittingOut = :sittingOut",
                // Without this, a connection that has just closed would be written back.
                ConditionExpression: "attribute_exists(connectionId)",
                ExpressionAttributeValues: {
                    ":sittingOut": { BOOL: sittingOut },
                },
            }));
        } catch (err) {
            if (err.name !== "ConditionalCheckFailedException") throw err;
        }
    }

    if (sittingOut) {
        await dynamodbClient.send(new DeleteItemCommand({
            TableName: voteTable,
            Key: {
                roomId: { S: roomId },
                // Votes are stored per user, under this name.
                connectionId: { S: userId },
            },
        }));
    }

    await broadcast("sit-out", { userId, sittingOut }, connections);
}

async function handleUserJoin(displayName: string, roomId: string, connectionId: string, userId: string, sittingOut: boolean) {
    logger.info("Entry handleUserJoin")
    const room = (await getRoom(roomId)).Items?.[0];
    if (!room) {
        await send(connectionId, "room-missing", {});
        return;
    }

    await saveConnection(roomId, connectionId, displayName, userId, sittingOut);

    const roomName = room.roomName.S;
    const cards = room.cards.L;
    const connections = await getRoomConnections(roomId);

    const participants = connections.map(participant => ({
        userId: participant.userId.S,
        displayName: participant.displayName.S,
        sittingOut: participant.sittingOut?.BOOL ?? false
    })) ?? [];
    const uniqueParticipantsMap = new Map();
    participants.forEach(participant => {
        if (!uniqueParticipantsMap.has(participant.userId)) {
            uniqueParticipantsMap.set(participant.userId, participant);
        }
    });
    const uniqueParticipants = Array.from(uniqueParticipantsMap.values());

    const card = room.ticketName.S;
    const votes = await getVotedUsers(roomId);
    const ownerUUID = room.ownerUUID.S;


    logger.info("Sending state")
    await send(connectionId, "state", {
        roomName: roomName,
        cards: cards.map(item => item.S),
        card: card,
        participants: uniqueParticipants,
        votes: votes,
        revealed: room.revealed ? JSON.parse(room.revealed.S) : null,
        ownerUUID: ownerUUID
    });

    await broadcast("user-join", { displayName, userId, sittingOut }, connections);
}

async function removeUser(roomId: string, connectionId: string) {
    logger.info("Entry removeUser")
    logger.info(`Removing ${connectionId} from room: ${roomId}`);

    await dynamodbClient.send(new DeleteItemCommand({
        TableName: connectionsTable,
        Key: {
            roomId: {
                S: roomId
            },
            connectionId: {
                S: connectionId
            }
        }
    }));
}

/** Sends one message. Returns false only when the connection no longer exists. */
async function send(connectionId: string, event: string, data: any): Promise<boolean> {
    try {
        await apiGateway.postToConnection({
            ConnectionId: connectionId,
            Data: JSON.stringify({ event, data })
        }).promise();
    } catch (err) {
        logger.error("Failed to send message to " + connectionId + ": " + err.message)
        return err.statusCode !== 410;
    }
    return true;
}

async function broadcast(event: string, data: any, roomConnections: any) {
    logger.info("Entry broadcast")
    await Promise.all(roomConnections.map(async connection => {
        // Only forget connections that are gone. Any other failure may be a blip on one that still works.
        if (!await send(connection.connectionId.S, event, data)) {
            await removeUser(connection.roomId.S, connection.connectionId.S);
        }
    }));
}

async function getRoom(roomId: string) {
    logger.info("Entry getRoom")
    return await dynamodbClient.send(new QueryCommand({
        TableName: roomTable,
        ConsistentRead: true,
        KeyConditionExpression: "roomId = :roomId",
        ExpressionAttributeValues: {
            ':roomId': {
                S: roomId
            },
        },
    }));
}

async function getVotes(roomId: string) {
    logger.info("Entry getVotes roomId=" + roomId)
    return await dynamodbClient.send(new QueryCommand({
        TableName: voteTable,
        ConsistentRead: true,
        KeyConditionExpression: "roomId = :roomId",
        ExpressionAttributeValues: {
            ":roomId": {
                S: roomId
            },
        },
    }));
}

async function saveConnection(roomId: string, connectionId: string, displayName: string, userId: string, sittingOut: boolean) {
    logger.info("Entry saveConnection")
    await dynamodbClient.send(new PutItemCommand({
        TableName: connectionsTable,
        Item: {
            roomId: {
                S: roomId
            },
            connectionId: {
                S: connectionId
            },
            userId: {
                S: userId
            },
            displayName: {
                S: displayName
            },
            sittingOut: {
                BOOL: sittingOut
            },
            ttl: {
                N: getTTL()
            }
        }
    }));
    logger.info(`${connectionId} joined room ${roomId}`);
}

async function getRoomConnections(roomId: string) {
    logger.info("Entry getRoomConnections")
    // Reads the table rather than the index, which can lag behind and miss someone who has just joined.
    const result = await dynamodbClient.send(new QueryCommand({
        TableName: connectionsTable,
        ConsistentRead: true,
        KeyConditionExpression: "roomId = :roomId",
        ExpressionAttributeValues: {
            ':roomId': {
                S: roomId
            }
        },
    }));
    return result.Items ?? [];
}

function getTTL() {
    return `${Math.floor(Date.now() / 1000) + 28800}`;
}

const handlerClass = new DefaultHandler();
export const lambdaHandler = handlerClass.handler.bind(handlerClass);
