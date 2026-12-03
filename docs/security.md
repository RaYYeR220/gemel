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
clearing contract's inventory watermark (a quarter of the gETH inventory), plus 10%. If that buy costs more than
`DEMO_DRAIN_MAX_USDC` or more than the signer holds, nothing is sent. The button then shows Base's inventory and the
last inventory move.

## Limits

| Variable | Default | Meaning |
|---|---|---|
| `DEMO_IP_PER_MIN` | 6 | Clicks per visitor in any 60 s |
| `DEMO_IP_PER_DAY` | 30 | Clicks per visitor per UTC day |
| `DEMO_DAILY_CAP` | 60 | Orders across all visitors per UTC day; a burst counts as 10 |
| `DEMO_RC_FLOOR_LREACT` | 3 | The clearing contract's lREACT balance below which nothing is sent |
| `DEMO_DRAIN_MAX_USDC` | 6 | The largest buy "Empty Base's gETH" may send |

The visitor is identified by `x-real-ip`, or else the first `x-forwarded-for` entry. The limits are kept in memory,
**per server instance**. A host that runs several instances at once multiplies them by the instance count, and a cold
start resets them. The clearing contract's lREACT floor and the signer's own balances are on-chain checks, so they hold
across instances.

## Checks before anything is signed

1. The click limits. A refusal answers `429` with `Retry-After`.
2. The service guard. It refuses if the reads are stale, the pool is paused, the clearing contract owes Reactive or is
   under its lREACT floor, or a hook owes its callback proxy. A refusal answers `503 {reason}`, and the buttons show
   that reason.
3. The action's plan: the side and size of each order. A drain over its cap answers `409`.
4. The signer's funds. The signer needs at least 0.0005 ETH on each chain it sends on. It also needs at least 0.5 USDC
   or 0.0003 gETH in each input its orders take, or the orders' total if that is larger.
5. The limits again, then the click is counted, all within the same tick.

Requests that a browser marks as coming from another site are refused.

## Nonces

Each chain has one async lock. Inside the lock, the nonce is the send endpoint's pending count, or one past the last
nonce this instance broadcast, whichever is higher. The lock is held only until the transactions are broadcast. A
click that waits more than 8 s for the lock gets `503 busy` with `Retry-After`. If a send is refused for its nonce
(`nonce too low`, `replacement underpriced`), it is signed again once with a fresh nonce. After any failed broadcast,
the next click reads the nonce from the endpoint again, so an unused nonce is filled rather than skipped. A burst takes
the Base lock and then the Unichain lock, always in that order.
