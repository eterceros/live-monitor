// The board's two doors, mocked: the socket (`/ws?snap=0`) only brings changes,
// and the state comes from GET /api/tasks (see src/loadGuard.js).

/** A socket that says nothing, or whatever `onSocket(ws)` makes it say. */
export const mockSocket = (page, onSocket = () => {}) => page.routeWebSocket('**/ws?*', onSocket);

/** The board's state. Call it after the spec's own catch-all /api route: the last one registered wins. */
export const mockSnapshot = (page, snapshot) => page.route('**/api/tasks', (r) => (
  r.request().method() === 'GET' ? r.fulfill({ json: snapshot }) : r.fallback()));
