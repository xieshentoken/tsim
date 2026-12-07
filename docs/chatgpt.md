# ChatGPT collaboration

ThermalSim can share selected task information with your signed-in ChatGPT and
receive proposed material values, setup changes, explanations and revised STEP
models. Its built-in AI model and ChatGPT are separate connections. Disconnecting
ChatGPT does not change your AI provider, projects, previous results or browser login.

## Connect and disconnect

Use these commands in the ThermalSim composer. They work before you set up a
built-in AI model, and any pending attachments stay in the composer.

| Command | What it does |
| --- | --- |
| `/chatgpt` or `/chatgpt status` | Show the current connection state and the next step. |
| `/chatgpt connect` | Start the local receiver for a configured external HTTPS ingress. |
| `/chatgpt reconnect` | Close the old external-ingress session, revoke any active share and start a fresh session. |
| `/chatgpt disconnect` | Close the local connection and stop sharing. |
| `/chatgpt switch-account` | Disconnect and clear the old conversation link. Use **Open ChatGPT** to switch accounts yourself, review OAuth settings, then connect again. |

With a built-in model selected, you can also ask “Connect ThermalSim to ChatGPT”
or “Disconnect ChatGPT.” Confirm any connection change in the ThermalSim
dialog. Complete sign-in and consent in your browser. Never enter a runtime key,
password or OAuth token into the composer.

Open **ChatGPT collaboration → Configure**. Connection settings are stored with
your normal ThermalSim data. A migrated connection can reuse its existing OAuth
settings and public address if the external ingress routes to this device's
configured loopback port. Select **Connect**, then use **Open ChatGPT** and select
the matching ThermalSim connection. Finish OAuth sign-in if requested and use
`list_handoffs` to verify the connection. A successful
authorized tool call changes **Awaiting authorization** to **Connected**; this is
evidence of the last accepted call, not a continuous network health monitor.

Two connection options are available:

- **External HTTPS ingress** reuses an independently running public tunnel. It
  needs no OpenAI tunnel runtime key. Keep that external service running; GUI
  Disconnect closes ThermalSim's local receiver and leaves the external tunnel
  process alone. A temporary public URL may change if its tunnel is restarted.
- **OpenAI tunnel** starts a receiver and tunnel owned by this ThermalSim window.
  Enter its runtime key in the masked field when connecting. The key is not saved.
  Disconnect stops only the connection this window started. This option requires
  the corresponding OAuth and ChatGPT connection configuration. To reconnect,
  disconnect there and enter the key again.

Select **Disconnect** to stop sharing and receiving. Tool calls from ChatGPT then
fail or time out until you reconnect. Already received files and explanations stay
local. Browser login and ordinary ChatGPT conversations stay available. Reopening
ThermalSim starts disconnected and does not automatically share or resend a task.

Switching ChatGPT accounts clears the saved conversation and stops active sharing.
It preserves the tunnel and OAuth settings. Your ChatGPT login and the OAuth user
ID are separate; change the configured OAuth identity if the new connection uses
a different authorized identity. ThermalSim verifies OAuth tokens and cannot
identify your browser’s ChatGPT login or remove a connector from an old account.
Manage that account’s connector access in ChatGPT and its OAuth grant with your
provider if you want to withdraw access there. A new connection does not share
any existing handoff or retry an earlier upload.

## Materials, setup and document explanations

In the desired task, create a handoff, choose the material slots, settings and
reference text to share, and review the preview before publishing. Select
**Allow ChatGPT for this revision**. Only the selected revision is available.
Copy its instructions into the chosen ChatGPT conversation when needed.

Document sharing uses text extracted locally from supported attachments and the
excerpts you select. It is not a general automatic upload of every original PDF,
spreadsheet or image. Check extraction warnings and page references. Scanned pages
need a searchable text version. Material suggestions still need evidence and local
review; passing validation does not establish that a value is scientifically valid.

After ChatGPT replies, refresh the request, review its proposed changes and
explanation, then adopt the eligible changes in the original task. Adoption and
simulation remain local decisions with the normal mesh, resource and setup checks.

## STEP model changes

For automatic browser transfer, select a CAD handoff and **Preview browser
transfer**. Review the exact file, size, hash and instructions; select the dedicated
Chrome profile and an existing ChatGPT conversation with an empty composer. Confirm
and select **Send STEP in Chrome**. The Microsoft Playwright extension must be
installed and authorized, including local-file access. Its browser permission is
broader than a single tab; ThermalSim limits its own actions to the chosen conversation.

ThermalSim’s browser path accepts input and revised STEP files up to **512 MiB** each.
The browser and ChatGPT must also accept the upload under their own limits. ChatGPT returns a separate
candidate through the connection. ThermalSim checks the task identity, size and full
SHA-256 before saving it. **Import as project model** preserves the complete assembly
without an entity-count limit. **Prepare CAD setup in chat** fills the composer for
review; it does not start a simulation. Geometry checks and physical setup still apply.
The separate rectangular mapping shortcut supports up to eight rectangular solids.

If a send is interrupted, inspect the chosen conversation and the local transfer
record before retrying. ThermalSim does not automatically repeat an uncertain send.
Disconnect or revoke sharing to prevent further receipt. Keep original and returned
files separate, and review CAD intersections or other validity findings before meshing.

## Production checks and recovery

Use a separate project for acceptance work with the configured cloud model. Keep
customer projects and historical tasks out of that test project. Application updates
do not replace the existing data folder or AI credentials. Retain a verified program
and data rollback before removing older application copies. A receiver or tunnel
still using an old directory must be migrated before that directory is removed.
