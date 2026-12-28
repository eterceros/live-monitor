# A task's app on a phone

While a task's app runs, the green band of its card has «On the phone». It asks
which service, which network address of this machine and for how long (15, 60 or
240 minutes), and shows a QR code. `server/src/phoneshare.js` does the work.

Tailscale's address, if this machine has one, is offered first: it also works
from mobile data and on a Wi-Fi that keeps devices apart. Then come the local
networks. The board only reads the addresses; it never changes Tailscale.

With the code on screen, the dialog says whether another device has opened it
(a request with the key from an address that is not the share's own). After 20
seconds without one it says the likely cause and offers the other address, which
goes back to the form with its warnings. Once it arrives, the dialog says that
the first load can take about 10 seconds: a development build is large.

## How it is reached

The board opens one more listener, on the chosen address only, and relays HTTP
and WebSocket to that service. So an app bound to `127.0.0.1` works unchanged,
and so does one on a runner: the relay runs on the board's machine. The port
comes from `config.stack.portRange` (18080-18200 by default), the range that
`allow-lan.ps1` opens on private networks. The board does not touch the firewall.

The app sees `Host` and `Origin` as if it had been opened on its own machine
(development servers refuse others), plus `X-Forwarded-*`.

## What exposing a port risks, and what is done

| Risk | Answer |
| --- | --- |
| It stays open by accident | Off by default, always with an end, never saved: a board restart closes it. It also closes when the app stops, crashes or changes port, and when the machine loses that address. Closing cuts open connections. |
| Someone else on the network finds the port | Nothing reaches the app without the 128-bit key of the QR code, which becomes an `HttpOnly` cookie. A development server can serve source files, so an open port would not do. |
| It is offered to the Internet | Only private IPv4 ranges and Tailscale's are offered, never `0.0.0.0`. A `100.64.0.0/10` address counts as Tailscale only on Tailscale's own interface: some hotspots hand out the same range. |
| The relay is used to reach the board | The target is fixed when it opens; the board's own port is refused, and so are absolute URLs, `CONNECT` and unknown `Host` names. |
| The app receives the board's access cookie | Browsers share cookies between ports of one address. The relay removes the board's cookie and its own before the app sees the request. |
| The app's page writes to the board with that cookie | The board refuses writes and WebSockets whose `Origin` has a port of `config.stack.portRange`, shared or not: the page stays loaded on the phone after its share ends or the board restarts. The only exception is an `Origin` equal to the request's `Host`, which is a board running as a task's app. |
| Someone holds connections open without the key | 20 per device and 10 seconds each; a refused WebSocket is closed whole. |
| The key is captured on a public network | The board asks Windows how it classes the network. Unless it is private, or the way is Tailscale, it opens only after the person confirms; also while the class is not known yet. After the computer sleeps, a share trusted on a private network ends unless the network is still private. |
| The app's page frames the board to steal clicks | The board's own page is sent with `frame-ancestors 'self'`: a page of another port cannot frame it. |

## What remains

- It is plain http. Someone who can read the network's traffic sees the pages
  and the key. Do not use real passwords.
- The firewall rule the dialog suggests stays until the person removes it; the
  dialog gives the command, also after the share ends.
- Whoever has the code or the link can use the app until it closes.
- An app that trusts requests from its own machine will trust the phone.
- An app that already listens on every interface was reachable before and still
  is after closing; the dialog says so when it detects it.
- Only one service is relayed: a page that calls another on `localhost` fails
  there on the phone.

## Installable web apps

Installation, service workers, notifications, camera and microphone need a
secure address, and `http://192.168.x.x` is not one; `localhost` is. On Android,
[Chrome's port forwarding](https://developer.chrome.com/docs/devtools/remote-debugging/local-server)
over USB opens the app on the phone as `http://localhost:<port>`, without this
relay or the network. The dialog gives the steps with the right port. On an
iPhone the app has to be published at an https address.
