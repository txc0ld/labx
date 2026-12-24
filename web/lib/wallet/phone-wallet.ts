import { EthereumProvider } from "@walletconnect/ethereum-provider";
import { network, publicNode } from "@/lib/raffle/deployments";

/**
 * WalletConnect, for wallets on a phone: a QR code on a computer, the wallet apps themselves on a phone. It is large, so it
 * is only loaded when someone uses it. An earlier session is picked up again without asking.
 */
export function phoneWallet(projectId: string) {
  const { id } = network.chain;
  return EthereumProvider.init({
    projectId,
    showQrModal: true,
    optionalChains: [id],
    rpcMap: { [id]: publicNode },
    metadata: {
      name: "LABx",
      description: "NFT raffles",
      url: window.location.origin,
      icons: [`${window.location.origin}/apple-touch-icon.png`]
    },
    qrModalOptions: { themeMode: "light" }
  });
}
