# Security notes: the demo signer

The `/app` page has five buttons that send real testnet orders without a wallet. A server-side key signs them. This
page covers what that key can do and what stops it from being drained.

## The key

- The key lives in one environment variable, `GEMEL_DEMO_KEY`, on the server. Only
  `apps/web/lib/server/demo/signer.ts` reads it. That module starts with `import 'server-only'`, so a build fails if
  any browser code imports it.
- The key signs locally (viem `privateKeyToAccount`) and never leaves the process. Error messages name the variable,
  never its value. Responses carry only an error code. The server log gets an error's name and first line, with
  anything key-shaped masked.
- A unit test (`demo_keyNeverInClientCode`, `demo_keyNeverInBuiltClientChunks`) checks that no client component
  references the variable or the server modules, and that the built client chunks do not contain the variable name or
  the key.
- The key is a testnet-only demo key. It holds a few USDC and a little gETH and ETH per chain, and nothing else.

## What a click can spend

Sizes are fixed: a buy takes 0.2 USDC and a sell 0.00012 gETH. A burst sends five orders of each on the two chains.
The "Empty Base's gETH" button sends one Base buy sized from the pool. It is the smallest buy that takes Base under the
clearing contract's inventory watermark (a quarter of the gETH inventory), plus 10%. Nothing is sent in any of these
cases:

- The buy would cost more than `DEMO_DRAIN_MAX_USDC`, or more than the signer holds.
- The clearing contract's gETH move slot holds the next move back: a move is still under way, or moves are paused after
  a failed one.

The button then shows Base's inventory, the reason, and the last inventory move. A deposit waiting to land also delays
a move; no view exposes that, so the copy says so instead of claiming the move starts at once.

## Limits

| Variable | Default | Meaning |
|---|---|---|
| `DEMO_IP_PER_MIN` | 6 | Clicks per visitor in any 60 s |
| `DEMO_IP_PER_DAY` | 30 | Clicks per visitor per UTC day |
| `DEMO_IP_ORDERS_PER_DAY` | 20 | Orders per visitor per UTC day; a burst counts as 10 |
| `DEMO_DAILY_CAP` | 60 | Orders across all visitors per UTC day; a burst counts as 10 |
| `DEMO_RC_FLOOR_LREACT` | 3 | The clearing contract's lREACT balance below which nothing is sent |
| `DEMO_DRAIN_MAX_USDC` | 6 | The largest buy "Empty Base's gETH" may send |

The visitor is identified by `x-real-ip`, or else the first `x-forwarded-for` entry. An IPv6 address counts by its
/64, so one subscriber's prefix is one visitor. These headers are trusted because the host sets them: on Vercel, the
platform overwrites `x-real-ip` and `x-forwarded-for` with the client's address, so a client cannot choose its own.
Behind a host that passes these headers through from the client, the per-visitor limits would not hold. The global
daily cap and the on-chain checks still would.

The limits are kept in memory, **per server instance**. A host that runs several instances at once multiplies them by
the instance count, and a cold start resets them. The clearing contract's lREACT floor and the signer's own balances are
on-chain checks, so they hold across instances. A click counts against the limits when it passes its checks. If the
endpoint accepts none of its transactions (it refused them, gave no answer, or the click stopped before sending), the
click's orders are given back; the click itself still counts.

## Checks before anything is signed

1. The click and order limits. A refusal answers `429` with `Retry-After`.
2. The service guard. It refuses in any of these cases, answering `503 {reason}`, and the buttons show that reason:
   - its reads did not answer within 8 s (sooner if less of the click's time is left);
   - the reads are stale;
   - the pool is paused;
   - the clearing contract owes Reactive, or is under its lREACT floor;
   - a hook on a chain the click sends on owes its callback proxy. A hook's debt only delays its own fills.
3. The action's plan: the side and size of each order. A drain the policy would not act on answers `409`.
4. The signer's funds. The signer needs at least 0.0005 ETH on each chain it sends on. It also needs at least 0.5 USDC
   or 0.0003 gETH in each input its orders take, or the orders' total if that is larger.
5. The limits again, then the click is counted, all within the same tick.
6. Inside the signer lock, the funds are checked again against balances read afresh, less what this instance has
   broadcast. A broadcast counts until two of its chain's blocks after its receipt, or for at most 150 s without one.
   On one server instance, two clicks at once cannot both spend the same USDC.

Requests that a browser marks as coming from another site are refused.

## Nonces

Each chain has one async lock. Inside the lock, the nonce is the higher of two counts:

- the send endpoint's pending count;
- this instance's own count: one past the highest nonce it handed to the endpoint, and past every such nonce not yet
  mined.

A nonce is handed back, and may be signed again, in only two cases:

- The endpoint answered its broadcast with a refusal other than a nonce error. The transaction was never in the
  endpoint's pool.
- A later click finds the transaction dropped. Three things must all hold: its nonce is the next to be mined; the mined
  count has stood still below the instance's count for more than 20 s; and neither the read nor the send endpoint
  returns the transaction any more.

A transaction whose receipt is late, or whose broadcast got no answer, keeps its nonce, because it may still land.

If a send is refused for its nonce (`nonce too low`, `replacement underpriced`), the nonce counts as taken and the
transaction is signed again once with the next one. The lock is held only until the transactions are broadcast. A burst
takes the Base lock and then the Unichain lock, always in that order.

## Time limit per click

Each click has 18 s from its arrival. Every read, the wait for the signer lock, signing and the wait for receipts come
out of those 18 s.

- **The lock.** The wait for the signer lock ends after 8 s at most, and in any case while 4 s of the click's time are
  left.
- **Before signing.** The quote and the fresh balance read must finish while 4 s are left. A burst needs 1.75 s more
  for its timing. The guard's reads are bounded the same way; when they run out they answer `503 stale`, as above.
- **Signing.** Nothing is signed with less than 4 s left. A click stopped by any of these rules answers `503 busy` with
  `Retry-After`, and nothing is sent.
- **Every request** the demo signer makes to an endpoint gives up after 4 s and is tried once more.
- **Receipts** are waited for until the 18 s are up. An order whose receipt has not come by then is returned as pending,
  with its transaction hash linked on the page.
- **Endpoint outcomes.** A transaction the endpoint gave no answer for answers `502` with its hash, because it may still
  land. A transaction that confirmed without placing an order answers `502` with its hash. A broadcast the endpoint
  refused answers `502`, and nothing was sent.
- **Bursts.** A burst returns every transaction it handed to an endpoint: as an order, as pending, or as failed.

When a drain is refused, the last inventory move is waited for for at most 4 s. The answer then goes out without it.
