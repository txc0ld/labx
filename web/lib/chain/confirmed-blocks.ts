import type { DeploymentManifest } from "./types";

type Deployment = Pick<DeploymentManifest, "chainId" | "address">;
/**
 * The newest block of a transaction this page session confirmed for each raffle, by chain and raffle contract: Create's
 * last step, a transaction the raffle page confirmed, or an owner review's approval or revocation. A page that mounts
 * afterwards, such as the raffle page Create opens, reads from it rather than from a node still behind it. It lives only
 * in this document's memory, so no link can set it, and a full reload starts again with no minimum.
 */
const confirmedBlocks = new Map<string, Map<bigint, bigint>>();
const deploymentKey = (deployment: Deployment) => `${deployment.chainId}:${deployment.address.toLowerCase()}`;
export function noteConfirmedBlock(deployment: Deployment, id: bigint, block: bigint) {
  const raffles = confirmedBlocks.get(deploymentKey(deployment)) ?? new Map<bigint, bigint>();
  if (block > (raffles.get(id) ?? 0n)) raffles.set(id, block);
  confirmedBlocks.set(deploymentKey(deployment), raffles);
}
/** The block noted for raffle `id`, or 0n. */
export function confirmedBlockOf(deployment: Deployment, id: bigint) {
  return confirmedBlocks.get(deploymentKey(deployment))?.get(id) ?? 0n;
}
/** The newest block noted for any raffle of the deployment, or 0n. */
export function newestConfirmedBlock(deployment: Deployment) {
  let newest = 0n;
  for (const block of confirmedBlocks.get(deploymentKey(deployment))?.values() ?? []) if (block > newest) newest = block;
  return newest;
}
