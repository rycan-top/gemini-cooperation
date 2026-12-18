// Shared route context & loopback guard helpers extracted from web.js (P1-2).

export function buildCooperationRouteContext({ verifyMutationAuth, broadcastSse, getCooperationToken }) {
  return {
    verifyMutationAuth: typeof verifyMutationAuth === "function" ? verifyMutationAuth : () => false,
    broadcastSse: typeof broadcastSse === "function" ? broadcastSse : () => {},
    getCooperationToken: typeof getCooperationToken === "function" ? getCooperationToken : () => "",
  };
}
