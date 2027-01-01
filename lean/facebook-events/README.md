# Schedule Facebook Page events

This optional worker fills the English Facebook **Create event** form in Playwright. It supports a single in-person event per Postiz post. Postiz schedules when the event is announced. The event itself has separate start and end times. Posts and Stories continue to use the Graph API.

Browser automation is unofficial. Facebook can change the form, expire a login or require an identity check. Confirm your use is permitted by Meta and your organization. Test with a Page you control before relying on unattended publication.

## Pair a channel

Run one worker per connected Facebook Page on the same Linux host as the publishing process. Use a dedicated, unprivileged user with a graphical session for setup, Node 22.24.0, pnpm 12.29.0 and the Linux libraries and sandbox support required by Playwright Chromium. Keep the profile outside the checkout, uploads, container images and shared storage. Anyone with access to it may be able to act as the logged-in user.

1. Connect the Page in Postiz as usual. From the Postiz Integration record use its organizationId, id, internalId (the numeric Facebook Page ID) and the Page's exact Facebook display name. No token, password or two-factor secret goes into this configuration.
2. In the worker shell, replace the four examples below. Choose a short, private socket directory. Unix socket paths have a platform length limit, typically 107 bytes including the channel ID and suffix.

   ```sh
   cd lean/facebook-events
   export FACEBOOK_EVENTS_HOME="$HOME/.local/state/postiz-fb"
   export FACEBOOK_EVENTS_SOCKET_DIR="$HOME/.local/run/postiz-fb"
   export FACEBOOK_EVENTS_ORG_ID="your-organization-id"
   export FACEBOOK_EVENTS_CHANNEL_ID="your-integration-id"
   export FACEBOOK_EVENTS_PAGE_ID="123456789"
   export FACEBOOK_EVENTS_PAGE_NAME="Your Page"
   pnpm install --ignore-workspace --frozen-lockfile
   pnpm exec playwright install chromium
   node worker.mjs login
   ```

3. Sign in directly in the dedicated browser. Complete any Facebook verification, select English (US), switch to the intended Page and press Enter in the terminal. The worker reopens the saved profile headlessly and checks the host on a blank event form. This step publishes nothing. A missing active Page identity or unexpected host stops setup.
4. Run `node worker.mjs serve` under the same account with the same environment. Keep it running under your process manager. Chromium starts on demand. Only one event can use a profile at a time. Stagger publications for the same Page.
5. Set **only** `FACEBOOK_EVENTS_SOCKET_DIR` on Postiz frontend, API and publishing workers and restart those processes. The frontend receives a boolean flag. The publisher must be able to access the private directory and its sockets. For Lite use the Compose override below. Never expose a socket over TCP or share the browser profile with Postiz.

For Lite, create a local override alongside `lean/lite.yaml`. Set `FACEBOOK_EVENTS_SOCKET_DIR` in the Compose shell to the absolute host socket directory used above. With a rootless engine ensure the mapped container user can access the directory. Recreate Postiz with the override after building the updated image and applying any upstream schema changes.

```yaml
services:
  postiz:
    environment:
      FACEBOOK_EVENTS_SOCKET_DIR: /run/fb
    volumes:
      - "${FACEBOOK_EVENTS_SOCKET_DIR:?Set the host socket directory}:/run/fb:ro"
```

## Publish and recover

Choose the paired Facebook channel, select **Event**, and enter a name, local start and end, timezone, specific venue, description in the message field and optionally an HTTPS ticket link and one JPEG or PNG cover up to 10 MiB. Choose the announcement time before the event starts. Do not add a repeater or follow-up comments. Saving a draft does not publish. **Post now** or a due scheduled event authorizes a real click on **Create event**. The resulting Facebook URL appears on the published post. Edit a published event directly on Facebook.

If a session expires, stop that channel's worker, repeat login and restart it. For a form error, verify the host, timezone, venue and English labels before retrying. An unpaired channel cannot publish an event. Unset the socket setting to disable the feature after reconciling queued events.

Keep the worker's state directory across restarts. Each result file is named after the SHA-256 of the Postiz post ID. A confirmed result reuses its URL on replay. A pending result means Facebook may already have accepted the submission. Check the Page manually before taking any action. Do not blindly retry, clear the record or duplicate the post. A new post has a new ID and can create a second event. Once absence is confirmed, schedule a new post. To retire a worker, stop it and revoke its Facebook session.

## Offline verification

Run `node --test lean/facebook-events/*.test.mjs` from the repository root. After building the backend, run `node --test lean/tests/facebook-dto.test.cjs lean/tests/facebook-events.test.cjs`. These tests use a simulated Facebook form and a real local socket with a stand-in browser. They do not authenticate with Facebook.
