export function createClaudeForChromeMcpServer() {
  return {
    async start() {
      return undefined;
    },
    async stop() {
      return undefined;
    },
  };
}

export const BROWSER_TOOLS = [];

export default {
  createClaudeForChromeMcpServer,
  BROWSER_TOOLS,
};
