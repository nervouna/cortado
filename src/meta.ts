import pkg from "../package.json" with { type: "json" };

export const SERVER_NAME = pkg.name;
export const SERVER_VERSION = pkg.version;
export const USER_AGENT = `Cortado/${SERVER_VERSION} (+https://github.com/nervouna/cortado)`;
export const MCP_PATH = "/mcp";
export const AUTHORIZE_PATH = "/authorize";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
