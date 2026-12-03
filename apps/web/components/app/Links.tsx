import { explorerAddress, explorerTx, type ChainKey } from '@gemel/sdk';
import { shortHex } from '@/lib/format';
import styles from './Links.module.css';

type Net = ChainKey | 'lasna';

const NET_NAME: Record<Net, string> = { base: 'Base Sepolia', unichain: 'Unichain Sepolia', lasna: 'Reactive Lasna' };

/** A transaction, linked to its chain's explorer. Every tx on the page goes through here. */
export function TxLink({ chain, hash, children }: { chain: Net; hash: string; children?: React.ReactNode }) {
  return (
    <a
      className={styles.link}
      href={explorerTx(chain, hash as `0x${string}`)}
      target="_blank"
      rel="noreferrer"
      data-tx={hash}
      data-chain={chain}
      title={`${hash} on ${NET_NAME[chain]}`}
    >
      {children ?? <span className="mono">{shortHex(hash)}</span>}
    </a>
  );
}

/** An address, linked to its chain's explorer. */
export function AddrLink({ chain, address, full = false }: { chain: Net; address: string; full?: boolean }) {
  return (
    <a
      className={styles.link}
      href={explorerAddress(chain, address)}
      target="_blank"
      rel="noreferrer"
      data-addr={address}
      data-chain={chain}
      title={`${address} on ${NET_NAME[chain]}`}
    >
      <span className={`mono ${full ? styles.full : ''}`}>{full ? address : shortHex(address)}</span>
    </a>
  );
}
