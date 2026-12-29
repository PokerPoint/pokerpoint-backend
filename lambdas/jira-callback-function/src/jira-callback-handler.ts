import {LambdaInterface} from "@aws-lambda-powertools/commons";
import {Logger} from "@aws-lambda-powertools/logger";
import {APIGatewayEvent, APIGatewayProxyResult, Context} from "aws-lambda";
import {DynamoDBClient, PutItemCommand} from "@aws-sdk/client-dynamodb";
import {GetSecretValueCommand, SecretsManagerClient} from "@aws-sdk/client-secrets-manager";
import {isId} from "../../../shared/limits";

const logger = new Logger({ serviceName: "JiraCallback" });
const dynamodbClient = new DynamoDBClient();
const secretsManager = new SecretsManagerClient({});

const jiraTable = process.env.JiraTable;
const atlassianSecret = process.env.AtlassianSecret;
const baseDomainName = process.env.BaseDomainName;
const environment = process.env.Environment;

const TTL_SECONDS = 28800; // 8 hours TTL

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": `https://www.${baseDomainName}`,
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "OPTIONS,POST",
};

/**
 * Signing in to Jira takes two requests. Jira sends the browser to GET /jira/callback, which passes the
 * one-time code on to the site. The site checks that this browser started the sign-in, and only then
 * sends the code to POST /jira/link. Exchanging it in the first step would let anyone attach another
 * person's Jira to their own room by getting them to approve a link.
 */
export class JiraCallbackHandler implements LambdaInterface {
    public async handler(
        event: APIGatewayEvent,
        _context: Context
    ): Promise<APIGatewayProxyResult> {
        return event.httpMethod === "POST" ? await link(event) : returnToSite(event);
    }
}

function returnToSite(event: APIGatewayEvent): APIGatewayProxyResult {
    const { state, code } = event.queryStringParameters ?? {};
    // In the fragment, so that it is never sent to a server or in a Referer header.
    const result = new URLSearchParams({ "jira-state": state ?? "", ...(code && { "jira-code": code }) });

    return {
        statusCode: 302,
        headers: {
            Location: `https://www.${baseDomainName}/app/#${result}`,
            "Cache-Control": "no-store",
        },
        body: ""
    };
}

async function link(event: APIGatewayEvent): Promise<APIGatewayProxyResult> {
    const reply = (statusCode: number, body: object) => ({
        statusCode,
        headers: CORS_HEADERS,
        body: JSON.stringify(body),
    });

    try {
        let body: any;
        try {
            body = JSON.parse(event.body || "{}");
        } catch {
            return reply(400, { error: "Invalid JSON in request body" });
        }
        const { code, userId, roomId } = body ?? {};

        if (typeof code !== "string" || !code || code.length > 4096 || !isId(userId) || !isId(roomId)) {
            return reply(400, { error: "Missing or invalid code, userId or roomId" });
        }

        const secretValue = JSON.parse(await getSecretValue(atlassianSecret));

        const tokenResponse = await fetch("https://auth.atlassian.com/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                grant_type: "authorization_code",
                client_id: secretValue.JiraClientId,
                client_secret: secretValue.JiraClientSecret,
                code,
                redirect_uri: `https://api.${environment}.${baseDomainName}/jira/callback`
            })
        });

        if (!tokenResponse.ok) {
            logger.error(`Token exchange failed with ${tokenResponse.status}`);
            return reply(502, { error: "Jira did not accept the sign-in" });
        }

        const tokenData = await tokenResponse.json();
        const accessToken = tokenData.access_token;

        const cloudResponse = await fetch("https://api.atlassian.com/oauth/token/accessible-resources", {
            headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (!cloudResponse.ok) {
            logger.error(`Failed to get accessible resources: ${cloudResponse.status}`);
            return reply(502, { error: "Failed to get Jira Cloud ID" });
        }

        const cloudId = (await cloudResponse.json())?.[0]?.id;

        if (!cloudId) {
            logger.error("No accessible Jira Cloud ID found");
            return reply(502, { error: "No Jira Cloud ID found" });
        }

        const now = Math.floor(Date.now() / 1000);

        await dynamodbClient.send(new PutItemCommand({
            TableName: jiraTable,
            Item: {
                userId: { S: userId },
                roomId: { S: roomId },
                accessToken: { S: accessToken },
                expiresAt: { N: `${now + tokenData.expires_in}` },
                cloudId: { S: cloudId },
                ttl: { N: `${now + TTL_SECONDS}` },
            }
        }));

        return reply(200, { linked: true });
    } catch (error) {
        logger.error("Error while linking Jira", error);
        return reply(500, { error: "Internal server error" });
    }
}

async function getSecretValue(secretName: string) {
    const data = await secretsManager.send(
        new GetSecretValueCommand({
            SecretId: secretName,
        })
    );
    if (!data.SecretString) {
        throw new Error(`No secret found for ${secretName}`);
    }
    return data.SecretString;
}

const handlerClass = new JiraCallbackHandler();
export const lambdaHandler = handlerClass.handler.bind(handlerClass);
