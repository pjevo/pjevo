# Pjevo accounts and credits

The Rust server owns sessions, passkeys, personal library data, credit reservations and report decisions in the library SQLite database. Processing workers receive song jobs and never handle account cookies, passkeys or balances.

## Run locally

A fresh desktop install starts in single-user mode. For persistent account mode on the default local library, create the ignored marker with `touch .runtime/accounts.enabled` and restart with `./restart.sh`. Use `PJEVO_ACCOUNTS=0 ./restart.sh` to return to single-user mode for one launch. The marker has no effect on separate test libraries. To try accounts with an isolated library, run these commands from the repository root with the current web bundle and server built. Use a separate port if another copy of Pjevo is running.

```sh
source ./env.sh
PJEVO_DATA="$(mktemp -d)" PJEVO_ACCOUNTS=1 PJEVO_OFFLINE=1 PORT=4788 server/target/debug/pjevo
```

Open [localhost:4788](http://localhost:4788). Local account mode redirects the numeric loopback URL to localhost before creating a guest. The two origins have separate browser storage. The Rust WebAuthn dependency requires OpenSSL development files. On macOS with Homebrew, set `OPENSSL_DIR="$(brew --prefix openssl@3)"` for Cargo if autodetection fails.

### Test with one local reviewer

For the default desktop library, put a registered account ID from **Account → Profile** in the ignored file `.runtime/reviewer.id`. With local accounts enabled, create `.runtime/allow-self-review` and restart the app. You can also set `PJEVO_REVIEWER_ID` and `PJEVO_ALLOW_SELF_REVIEW=1` when launching the server directly.

Submit an issue, then open **Account → Review reports** and approve it. A qualifying approval adds 2 permanent credits to that same account. Ordinary duplicate checks still apply. Remove the marker and restart to disable self-review. Existing rewards remain. A hosted server ignores this setting even if the flag is set.

## Hosted deployment

- Set `PJEVO_PUBLIC_ORIGIN` to the canonical HTTPS origin, for example `https://pjevo.com`. This always enables accounts. The hostname is the passkey relying party ID. Use a stable hostname before registering real users.
- Keep the proxy's same-origin checks, public host and forwarded HTTPS scheme. Forward `Cookie`, `Set-Cookie`, `X-Pjevo-Account`, `X-Pjevo-Play` and `X-Pjevo-Review` to and from the orchestrator as appropriate. Never cache personalized API or audio responses at the proxy. Preserve the browser's range and validation headers. The trusted edge supplies the client IP for rate limits.
- Route one library to one orchestrator. Include its SQLite database in the existing checkpoint and restore path. In-flight passkey prompts expire on restart and can be repeated.
- To enable human report review, register a trusted operator, copy their ID from **Account → Profile**, and configure `PJEVO_REVIEWER_ID` on the Rust server. **This role also controls shared-library edits, deletion, manual repair decisions and priority overrides.** A reviewer cannot approve their own report. Without a reviewer, subjective reports stay pending.

## Accounts

Guests receive a persistent session automatically. Use the balance button to register a passkey, sign in, see credit history, edit a profile, manage passkeys and devices, export data or delete the account. In Sing mode the same button opens a side panel. Registration provides six single-use recovery codes. Store them separately. Generating new codes invalidates the previous set. Keep at least one passkey.

Guest sessions last 180 days and signed-in sessions last 30 days. Sensitive operations for members require verification within the previous five minutes. Sessions rotate after verification. Clearing cookies can disconnect guests from their data and earned credits. Guest creation, authentication attempts, reports and song starts are rate limited. A fresh guest cookie or passkey cannot prove a person is unique.

A new registration upgrades the guest in place. Signing into an existing account merges guest favorites, history, queue, playlists, eligible settings and unspent earned credits once. The existing member allowance stays unchanged. Shared recordings survive account deletion. Older single-user likes and playlists remain in desktop mode and are never assigned automatically to a visitor.

Queue changes sync between devices. The app preserves a performance already in progress when another device changes singer or mixer defaults. Playback position, microphone and output hardware stay local. Stale preference writes receive the server value for conflicting keys.

The server scopes **Requests** to the current guest or member. A shared recording can appear in the history of several people who requested it. Repairs appear for the people who reported them. Only registered reviewers can see the full queue and requester identities. Deleting an account removes its attribution. Ready recordings remain in the shared library.

On upgrade, the hosted library can link in-flight jobs through their credit reservations. It cannot reliably identify the owners of older imports from titles alone. The Rust server retains recording IDs on settled reservations and can restore those links too.

## Credit rules

| Action | Effect |
| --- | --- |
| Monthly allowance | 5 for guests, 100 for members. Registration replaces the guest allowance. |
| Play | Reserve 1 at start. Settle at 10 seconds of listening or completion of a shorter track. An early skip or load failure releases the hold. |
| Request or import audio | Reserve 10 per requester when processing starts or they join a queued or running job. Settle on readiness. A later play costs 1. |
| Reviewer plays, requests and imports | Unlimited (∞). The usual session, rate limits and request ownership still apply. |
| First approved report for a distinct issue | Earn 2 permanent credits. |
| Browse, queue, pause, seek, change mix, report an issue | Free. |

Monthly allowances reset at midnight UTC on the first of each month. The app displays reset time locally. The ledger spends monthly credits first, then earned credits. A separate purchased balance is reserved for future use. Google login, bundles and payment processing are outside this release.

Reviewers see an infinity symbol on their account button. The server reports `balance.unlimited` separately from the numeric wallet. Reviewer activity uses zero-cost reservations and leaves the balance intact. Rewards still accumulate and the usual pricing resumes for new activity when the role is removed.

The unique play ID survives a reload in the same tab. A new performance requires another credit. Only one independent player can be active per account. After 45 seconds without updates another player can take over. Unsettled playback holds are released after two minutes without updates when the wallet is checked. Queue progression stops at zero available credits after the current performance.

In a [party](README.md#sing-together-on-a-phone-and-tv), the server fixes the paying account when the party starts. All devices share one reservation on that account. The server uses the highest elapsed checkpoint and settles once. Changing the main stage keeps the performance and reservation. Selecting another song or explicitly replaying one creates a new performance. When the host runs out of credits the queue stops. Guests never cover the shortfall.

An invite works with the automatic guest session and requires no passkey. Each device receives its own session-bound media ticket for the current song and only its own balance. Guests can add library songs to the queue. The host can request processing at the usual price.

Reopening Pjevo in the same browser uses a private, session-bound party token kept in local storage alongside the personal mix. After 30 seconds without contact, that device loses its media ticket and leaves the active roster. It can rejoin while the party is active. The server retains up to 24 inactive memberships, giving priority to the host. A connected TV can keep advancing the queue on the host’s credits while the host’s phone sleeps.

**Leave party** revokes the device’s membership. **End party** stops the party for everyone. The server also invalidates the invite and releases any unspent reservation when the last host membership is revoked or expires, all devices lose contact for two minutes, or the server restarts.

The media route checks the play ID, account, session and song before serving or revalidating audio. The mixer fetches short byte ranges. The browser can keep them privately and must check with the server on reuse. A matching ETag allows an authorized replay to reuse the bytes with a `304` response. A new play still follows the same credit rules. Review audio and personalized API responses use `no-store`. Elapsed listening time relies on client checkpoints, so these checks cannot prevent a modified client from retaining audio it already received.

Matching catalog IDs and byte-identical plain uploads share one processing job. Each account that requests the recording while it is queued or processing reserves 10 credits once, including when a saved link matches an active job. Repeated submissions by the same account and automatic retries keep the existing hold. A request that stays saved for later or matches an already playable recording costs no processing credits.

Readiness settles each hold. Terminal failure, removal or a return to waiting for audio releases all holds to their original funding periods. A manual retry reserves credits for the account that starts it. Previous requesters are never charged again automatically. A refund never revives expired monthly credits.

Before processing starts, each requester can withdraw independently. Canceling releases only that account’s reservation, even when the first requester cancels. The job keeps its audio, priority and remaining reservations until the last requester cancels or processing finishes. Reviewers can also cancel a waiting request on someone else’s behalf when it has at most one requester.

If you request the recording again while the shared job is queued or running, you rejoin at its current progress and reserve 10 credits again. Repeating the request while that reservation is active costs nothing extra. Once the recording is playable, there is no processing charge.

A repair may collect feedback from several people. Each issue records the version, reason, reporter and location. The earliest valid report earns the reward once. Rejecting a report allows the next eligible one to be reviewed. Repeated approvals and duplicate submissions cannot generate a second reward. Only a verified replacement of absent lyrics with non-draft timed lyrics qualifies automatically. Other cases use **Account → Review reports**, independently of repair completion. Contributors can see decisions under **Contributions**.

## Comparing repairs

Open **Account → Review reports** and choose **Play at** on a pending report. Playback starts at that report's timestamp or at the beginning if no time was supplied. The preview pauses the main player and leaves its song, queue and history in place. Switch between **Original** and **Fixed** at the same playback position, or use the timestamp button to replay the reported moment. For audio issues, choose a mix to isolate a stem. Lyrics and singer cues follow the selected version.

The original is the version submitted for repair. The fixed version appears when that job produces a change, even if the song was edited again later. A failed or unchanged job has no fixed version. Approving or rejecting a report decides the contribution reward independently of applying a repair. Preview requests check reviewer authorization, the pending report, the version and the exact recording or stem on the server. They do not start a normal play.

## Verification

Run the following checks after building the web app. The account browser test starts a temporary server with generated audio and a virtual authenticator. It needs Playwright and its Chromium binary. Set `PLAYWRIGHT` to the absolute path of the Playwright module if installed outside the project. Set `PJEVO_TEST_BINARY` and `PJEVO_TEST_ROOT` to test an isolated executable and a directory containing `web/dist`.

```sh
source ./env.sh
cargo build --locked --manifest-path server/Cargo.toml
cargo test --locked --manifest-path server/Cargo.toml
node --test web/test/*.mjs
node web/e2e/accounts.mjs
PJEVO_TEST_SERVER="$PWD/server/target/debug/pjevo" python3 tools/hosted_test.py
```
