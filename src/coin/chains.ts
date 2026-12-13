/**
 * The blockchains the Coin tab knows, keyed by DexScreener's chainId, with each provider's own id for the same chain:
 * GoPlus Security (EVM numeric id, 'solana', 'tron'), honeypot.is (simulated buy / sell: Ethereum, BSC, Base),
 * GeckoTerminal network id, DEXTools chain slug, Sourcify (EVM chain id) and the block explorer's token page.
 * Pure data, no I/O.
 */
export interface ChainInfo {
  /** DexScreener chainId. */
  id: string;
  label: string;
  /** EVM chain id (Sourcify, honeypot.is, GoPlus). */
  evm?: number;
  /** GoPlus token_security id ('1', '56', …, 'solana', 'tron'); undefined = no GoPlus coverage. */
  goplus?: string;
  /** honeypot.is simulates a buy and a sell on this chain. */
  honeypotIs?: boolean;
  /** GeckoTerminal network id. */
  gt?: string;
  /** DEXTools chain slug. */
  dextools?: string;
  /** Explorer token page prefix (the address is appended). */
  explorer?: string;
  /** Birdeye chain slug (site + public-api x-chain). */
  birdeye?: string;
  /** DexGuru network slug. */
  dexguru?: string;
  /** Bitquery v2 EVM network enum ('solana' = the Solana cube). */
  bitquery?: string;
}

export const CHAINS: readonly ChainInfo[] = [
  { id: 'solana', label: 'Solana', goplus: 'solana', gt: 'solana', dextools: 'solana', explorer: 'https://solscan.io/token/' },
  { id: 'ethereum', label: 'Ethereum', evm: 1, goplus: '1', honeypotIs: true, gt: 'eth', dextools: 'ether', explorer: 'https://etherscan.io/token/' },
  { id: 'bsc', label: 'BNB Chain', evm: 56, goplus: '56', honeypotIs: true, gt: 'bsc', dextools: 'bsc', explorer: 'https://bscscan.com/token/' },
  { id: 'base', label: 'Base', evm: 8453, goplus: '8453', honeypotIs: true, gt: 'base', dextools: 'base', explorer: 'https://basescan.org/token/' },
  { id: 'arbitrum', label: 'Arbitrum', evm: 42161, goplus: '42161', gt: 'arbitrum', dextools: 'arbitrum', explorer: 'https://arbiscan.io/token/' },
  { id: 'polygon', label: 'Polygon', evm: 137, goplus: '137', gt: 'polygon_pos', dextools: 'polygon', explorer: 'https://polygonscan.com/token/' },
  { id: 'avalanche', label: 'Avalanche', evm: 43114, goplus: '43114', gt: 'avax', dextools: 'avalanche', explorer: 'https://snowtrace.io/token/' },
  { id: 'optimism', label: 'Optimism', evm: 10, goplus: '10', gt: 'optimism', dextools: 'optimism', explorer: 'https://optimistic.etherscan.io/token/' },
  { id: 'ton', label: 'TON', gt: 'ton', dextools: 'ton', explorer: 'https://tonviewer.com/' },
  { id: 'tron', label: 'Tron', goplus: 'tron', gt: 'tron', dextools: 'tron', explorer: 'https://tronscan.org/#/token20/' },
  { id: 'sui', label: 'Sui', gt: 'sui-network', dextools: 'sui', explorer: 'https://suivision.xyz/coin/' },
  { id: 'hyperevm', label: 'HyperEVM', evm: 999, gt: 'hyperevm', explorer: 'https://hyperevmscan.io/token/' },
  { id: 'sonic', label: 'Sonic', evm: 146, goplus: '146', gt: 'sonic', dextools: 'sonic', explorer: 'https://sonicscan.org/token/' },
  { id: 'blast', label: 'Blast', evm: 81457, goplus: '81457', gt: 'blast', dextools: 'blast', explorer: 'https://blastscan.io/token/' },
  { id: 'linea', label: 'Linea', evm: 59144, goplus: '59144', gt: 'linea', dextools: 'linea', explorer: 'https://lineascan.build/token/' },
  { id: 'zksync', label: 'zkSync', evm: 324, goplus: '324', gt: 'zksync', dextools: 'zksync', explorer: 'https://era.zksync.network/token/' },
  { id: 'mantle', label: 'Mantle', evm: 5000, goplus: '5000', gt: 'mantle', dextools: 'mantle', explorer: 'https://mantlescan.xyz/token/' },
  { id: 'scroll', label: 'Scroll', evm: 534352, goplus: '534352', gt: 'scroll', dextools: 'scroll', explorer: 'https://scrollscan.com/token/' },
  { id: 'fantom', label: 'Fantom', evm: 250, goplus: '250', gt: 'ftm', dextools: 'fantom', explorer: 'https://ftmscan.com/token/' },
  { id: 'cronos', label: 'Cronos', evm: 25, goplus: '25', gt: 'cro', dextools: 'cronos', explorer: 'https://cronoscan.com/token/' },
  { id: 'unichain', label: 'Unichain', evm: 130, goplus: '130', gt: 'unichain', dextools: 'unichain', explorer: 'https://uniscan.xyz/token/' },
  { id: 'berachain', label: 'Berachain', evm: 80094, goplus: '80094', gt: 'berachain', dextools: 'berachain', explorer: 'https://berascan.com/token/' },
  { id: 'abstract', label: 'Abstract', evm: 2741, goplus: '2741', gt: 'abstract', dextools: 'abstract', explorer: 'https://abscan.org/token/' },
  { id: 'apechain', label: 'ApeChain', evm: 33139, gt: 'apechain', dextools: 'apechain', explorer: 'https://apescan.io/token/' },
  { id: 'pulsechain', label: 'PulseChain', evm: 369, gt: 'pulsechain', dextools: 'pulse', explorer: 'https://scan.pulsechain.com/token/' },
  { id: 'celo', label: 'Celo', evm: 42220, gt: 'celo', dextools: 'celo', explorer: 'https://celoscan.io/token/' },
  { id: 'metis', label: 'Metis', evm: 1088, gt: 'metis', dextools: 'metis', explorer: 'https://andromeda-explorer.metis.io/token/' },
  { id: 'seiv2', label: 'Sei', evm: 1329, gt: 'sei-evm', explorer: 'https://seitrace.com/token/' },
  { id: 'aptos', label: 'Aptos', gt: 'aptos', dextools: 'aptos', explorer: 'https://explorer.aptoslabs.com/coin/' },
  { id: 'near', label: 'NEAR', gt: 'near', explorer: 'https://nearblocks.io/token/' },
  { id: 'xrpl', label: 'XRP Ledger', gt: 'xrpl', explorer: 'https://xrpscan.com/token/' },
  { id: 'starknet', label: 'Starknet', gt: 'starknet-alpha', explorer: 'https://voyager.online/token/' },
  { id: 'osmosis', label: 'Osmosis', gt: 'osmosis' },
  { id: 'injective', label: 'Injective', gt: 'injective' },
  { id: 'hedera', label: 'Hedera', gt: 'hedera-hashgraph', explorer: 'https://hashscan.io/mainnet/token/' },
  { id: 'cardano', label: 'Cardano', gt: 'cardano', explorer: 'https://cardanoscan.io/token/' },
];

const BY_ID = new Map(CHAINS.map((c) => [c.id, c]));
const BY_GT = new Map(CHAINS.filter((c) => c.gt).map((c) => [c.gt as string, c]));

const EXTRA: Record<string, Pick<ChainInfo, 'birdeye' | 'dexguru' | 'bitquery'>> = {
  solana: { birdeye: 'solana', bitquery: 'solana' },
  ethereum: { birdeye: 'ethereum', dexguru: 'eth', bitquery: 'eth' },
  bsc: { birdeye: 'bsc', dexguru: 'bsc', bitquery: 'bsc' },
  base: { birdeye: 'base', dexguru: 'base', bitquery: 'base' },
  arbitrum: { birdeye: 'arbitrum', dexguru: 'arbitrum', bitquery: 'arbitrum' },
  polygon: { birdeye: 'polygon', dexguru: 'polygon', bitquery: 'matic' },
  avalanche: { birdeye: 'avalanche', dexguru: 'avalanche' },
  optimism: { birdeye: 'optimism', dexguru: 'optimism', bitquery: 'optimism' },
  sui: { birdeye: 'sui' },
  zksync: { birdeye: 'zksync' },
  fantom: { dexguru: 'fantom' },
};
for (const c of CHAINS as ChainInfo[]) Object.assign(c, EXTRA[c.id] ?? {});

export const chainOf = (id: string): ChainInfo => BY_ID.get(id) ?? { id, label: id ? id[0].toUpperCase() + id.slice(1) : '?' };
export const chainOfGt = (gt: string): ChainInfo | undefined => BY_GT.get(gt);

/** GeckoTerminal ids are "<network>_<address>": the longest known network prefix wins (polygon_pos has an underscore). */
export function splitGtId(id: string): { chain?: ChainInfo; address: string } {
  let best: ChainInfo | undefined;
  for (const c of CHAINS) if (c.gt && id.startsWith(c.gt + '_') && (!best || (c.gt.length > (best.gt as string).length))) best = c;
  if (best) return { chain: best, address: id.slice((best.gt as string).length + 1) };
  const i = id.indexOf('_');
  return { address: i >= 0 ? id.slice(i + 1) : id };
}

export const isEvmAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
export const isSolanaAddress = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);

export function explorerUrl(chainId: string, address: string): string | undefined {
  const c = chainOf(chainId);
  return c.explorer ? c.explorer + address : undefined;
}

export function dextoolsUrl(chainId: string, pairAddress: string): string {
  const slug = chainOf(chainId).dextools ?? chainId;
  return `https://www.dextools.io/app/en/${slug}/pair-explorer/${pairAddress}`;
}

export function dexscreenerUrl(chainId: string, pairAddress: string): string {
  return `https://dexscreener.com/${chainId}/${pairAddress}`;
}

export function birdeyeUrl(chainId: string, address: string): string | undefined {
  const b = chainOf(chainId).birdeye;
  return b ? `https://birdeye.so/${b}/token/${address}` : undefined;
}

export function dexguruUrl(chainId: string, address: string): string | undefined {
  const g = chainOf(chainId).dexguru;
  return g ? `https://dex.guru/token/${g}/${address}` : undefined;
}

/** PooCoin charts BSC tokens only. */
export const poocoinUrl = (chainId: string, address: string): string | undefined => (chainId === 'bsc' ? `https://poocoin.app/tokens/${address}` : undefined);

export function geckoterminalUrl(chainId: string, pairAddress: string): string | undefined {
  const gt = chainOf(chainId).gt;
  return gt ? `https://www.geckoterminal.com/${gt}/pools/${pairAddress}` : undefined;
}
