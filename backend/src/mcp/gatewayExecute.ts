/**
 * Gateway MCP work-plane execution bridge.
 *
 * Allows `POST /api/gateway/execute` and `relayhall_gateway_execute` to execute
 * any of the 29 allowlisted MCP work-plane tools under a validated `gateway_obo`
 * context, sharing `dispatchMcpToolCall` and `GATEWAY_OBO_MCP_TOOLS` in `mcp/server.ts`.
 */
import type { AcceptedGatewayObo } from '../services/gateway/GatewayOboService';
import { GatewayError } from '../services/gateway/GatewaySecurity';
import { dispatchMcpToolCall, GATEWAY_OBO_MCP_TOOLS } from './server';

export async function executeGatewayMcpTool(input: {
  accepted: AcceptedGatewayObo;
  oboToken: string;
  toolName: string;
  args: Record<string, unknown>;
}): Promise<unknown> {
  if (!GATEWAY_OBO_MCP_TOOLS.includes(input.toolName)) {
    throw new GatewayError(
      403,
      'GATEWAY_CLEARANCE_REFUSED',
      'This operation is not permitted for the current user and venue clearance.',
    );
  }
  const result = await dispatchMcpToolCall(input.toolName, input.args, {
    authorization: `Bearer ${input.oboToken}`,
    toolName: input.toolName,
  });
  const firstText = Array.isArray(result.content) && result.content[0] && 'text' in result.content[0]
    ? String(result.content[0].text)
    : '';
  if (result.isError) {
    if (firstText.includes('GATEWAY_CLEARANCE_REFUSED')) {
      throw new GatewayError(
        403,
        'GATEWAY_CLEARANCE_REFUSED',
        'This operation is not permitted for the current user and venue clearance.',
      );
    }
    throw new GatewayError(400, 'GATEWAY_MCP_TOOL_FAILED', firstText || 'Gateway MCP tool failed');
  }
  return result;
}
