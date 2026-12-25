import { SignClient } from "@walletconnect/sign-client";

type Host = {
  /** Signs, outside of the page. */
  __sign: (typed: string) => Promise<string>;
  __asked: (method: string) => Promise<void>;
};

/** A phone's side of WalletConnect. It agrees to the connection it is shown and signs payments, and nothing else. */
export async function phone(code: string, projectId: string, address: string) {
  const host = window as unknown as Host;
  const metadata = { name: "Test phone", description: "A test", url: window.location.origin, icons: [] };
  const client = await SignClient.init({ projectId, telemetryEnabled: false, metadata });
  client.on("session_proposal", async ({ id, params }) => {
    const { chains = [], methods = [], events = [] } = { ...params.requiredNamespaces.eip155, ...params.optionalNamespaces.eip155 };
    const accounts = chains.map(chain => `${chain}:${address}`);
    await (await client.approve({ id, namespaces: { eip155: { chains, accounts, methods, events } } })).acknowledged();
  });
  client.on("session_request", async ({ topic, id, params }) => {
    const { method, params: values } = params.request;
    await host.__asked(method);
    const answer =
      method === "eth_signTypedData_v4" ? { result: await host.__sign(values[1]) } : { error: { code: 5000, message: method } };
    await client.respond({ topic, response: { id, jsonrpc: "2.0", ...answer } });
  });
  await client.core.pairing.pair({ uri: code });
}
