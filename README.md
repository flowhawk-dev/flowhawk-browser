# @flowhawk/browser

The Flowhawk browser SDK: RUM spans, console logs, errors and session replay, linked to the backend traces they caused. It wraps the MIT-licensed HyperDX browser SDK and adds Flowhawk's endpoint and browser key, plus masking, replay sampling and an on/off switch taken from the flow's collection policy, applied without a redeploy.

It is light on your pages: what loads up front is about 3 KB gzipped. The recorder (HyperDX, about 190 KB gzipped with replay) is a separate chunk your bundler splits off, downloaded after the SDK's config says this page records and never when collection is off. Actions and errors reported while it loads are sent once it has.

```bash
npm install @flowhawk/browser
```

Docs: [flowhawk.dev/docs/sending-data](https://flowhawk.dev/docs/sending-data).

```js
import * as flowhawk from "@flowhawk/browser";

flowhawk.init({ service: "storefront", apiKey: "<workspace browser key>", endpoint: "https://api.flowhawk.dev" });
flowhawk.setUser({ id: user.id });
```

| Option | Default | What it is |
| --- | --- | --- |
| `service` | required | Service name on RUM spans, logs and sessions |
| `apiKey` | required | Workspace browser key (Settings > API keys, **Web pages**): it can send telemetry and read the browser config, never the business map. An ingest key also works. Local dev mode accepts any value |
| `endpoint` | `http://localhost:4000` | Flowhawk API, which serves `/v1/browser/config`: `https://api.flowhawk.dev` on the hosted service |
| `flow` | the flow named like the service | Flow whose collection policy applies |
| `version`, `environment` | | |
| `tracePropagationTargets` | same origin | Requests that get a `traceparent` header |
| `otlpUrl` | from the server | OTLP endpoint override |
| `configTimeoutMs` | 2000 | How long the first page load waits for a config |
| `hyperdx` | | Extra HyperDX options; masking and the remote switches always win |

Also exported: `setAttributes`, `addAction`, `recordException`, `attachToReactErrorBoundary`, `getSessionId`, `getSessionUrl` (the session in Flowhawk) and `shutdown`.

User feedback from your own form goes to Issues > User feedback, linked to this session's replay and to the issue of an error in the same trace:

```js
const sent = await flowhawk.sendFeedback({ message: form.message, email: form.email }); // false if it couldn't be sent; never throws
```

The first visit records nothing if the control plane can't be reached (fails closed); `init` never throws. Inputs and text are masked unless the policy turns masking off.

Full description: [flowhawk.dev/docs/sending-data](https://flowhawk.dev/docs/sending-data).
