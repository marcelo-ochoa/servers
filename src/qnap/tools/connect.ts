import { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";

let nas_host: string | null = null;
let nas_sid: string | null = null;
let nas_credentials: { host: string; user: string; password: string } | null = null;
let renewing_session = false;

// A QTS session (the NAS_SID cookie) expires after a while. Once it does, the
// NAS keeps answering HTTP 200, but the payload carries authPassed=0 (or a
// negative auth_code) and no data, so the parsers return empty results
// instead of raising an error. Renewing the session and replaying the request
// keeps the server usable without having to restart it.
const SESSION_EXPIRED_PATTERNS = [
    /<authPassed>\s*(?:<!\[CDATA\[)?0(?:\]\]>)?\s*<\/authPassed>/i,
    /<auth_code>\s*-\d+\s*<\/auth_code>/i,
];

function isSessionExpired(body: string): boolean {
    return SESSION_EXPIRED_PATTERNS.some((pattern) => pattern.test(body));
}

export function getNasHost(): string | null {
    return nas_host;
}

export function getNasSid(): string | null {
    return nas_sid;
}

export function setNasConnection(host: string, sid: string): void {
    nas_host = host;
    nas_sid = sid;
}

export function clearNasConnection(): void {
    nas_host = null;
    nas_sid = null;
    nas_credentials = null;
}

export async function initializeApi(host: string, username?: string, password?: string) {
    const user = username || process.env.QNAP_USER;
    const pwd = password || process.env.QNAP_PASSWORD;

    if (!user || !pwd) {
        throw new Error("Credentials not provided and QNAP_USER/QNAP_PASSWORD env variables not set.");
    }

    // Directly perform the connection logic
    const b64_pwd = Buffer.from(pwd).toString('base64');
    const url = `${host}/cgi-bin/authLogin.cgi?user=${user}&pwd=${b64_pwd}`;

    try {
        const response = await fetchWithTimeout(url);
        const text = await response.text();

        // Extract SID using regex
        const sidMatch = text.match(/<authSid><!\[CDATA\[([^\]]*)\]\]><\/authSid>/);
        const sid = sidMatch ? sidMatch[1] : null;

        if (sid) {
            setNasConnection(host, sid);
            nas_credentials = { host, user, password: pwd };
        } else {
            throw new Error(`Login failed. Response: ${text}`);
        }
    } catch (error: any) {
        throw new Error(`Error connecting to QNAP: ${error.message}`);
    }
}

async function fetchWithTimeoutOnce(url: string, options: any = {}, timeout = 60000) {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);

    const headers = {
        ...options.headers,
        'Referer': nas_host ? `${nas_host}/cgi-bin/index.cgi` : '',
    };

    if (nas_sid) {
        (headers as any)['Cookie'] = `NAS_SID=${nas_sid}`;
    }

    try {
        const response = await fetch(url, {
            ...options,
            headers,
            signal: controller.signal
        });
        clearTimeout(id);
        return response;
    } catch (error) {
        clearTimeout(id);
        throw error;
    }
}

async function fetchWithTimeout(url: string, options: any = {}, timeout = 60000) {
    const response = await fetchWithTimeoutOnce(url, options, timeout);

    // Nothing to renew with (not connected yet, or we are already inside a
    // renewal), so the response is returned untouched.
    if (!nas_credentials || renewing_session) {
        return response;
    }

    const body = await response.clone().text();
    if (!isSessionExpired(body)) {
        return response;
    }

    renewing_session = true;
    try {
        await initializeApi(nas_credentials.host, nas_credentials.user, nas_credentials.password);
    } finally {
        renewing_session = false;
    }

    return fetchWithTimeoutOnce(url, options, timeout);
}

export async function connectHandler(request: CallToolRequest) {
    const { host, username, password } = request.params.arguments || {};

    if (
        typeof host !== "string" || !host ||
        typeof username !== "string" || !username ||
        typeof password !== "string" || !password
    ) {
        return {
            content: [{ type: "text", text: "Missing or invalid host, username, or password argument." }],
            isError: true,
        };
    }

    const b64_pwd = Buffer.from(password).toString('base64');
    const params = new URLSearchParams({
        user: username,
        pwd: b64_pwd
    });
    const url = `${host}/cgi-bin/authLogin.cgi?${params.toString()}`;

    try {
        const response = await fetchWithTimeout(url);
        const text = await response.text();

        // Extract SID using regex
        const sidMatch = text.match(/<authSid><!\[CDATA\[([^\]]*)\]\]><\/authSid>/);
        const sid = sidMatch ? sidMatch[1] : null;

        if (sid) {
            setNasConnection(host, sid);
            return {
                content: [{ type: "text", text: `Connected successfully to ${host}.` }],
                isError: false,
            };
        } else {
            return {
                content: [{ type: "text", text: "Login failed. Please check your credentials." }],
                isError: true
            };
        }
    } catch (error: any) {
        return {
            content: [{ type: "text", text: "Error connecting to QNAP NAS. Please verify the host and network connectivity." }],
            isError: true
        };
    }
}

export { fetchWithTimeout };
