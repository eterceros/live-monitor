// Applies the saved theme before the first paint, like i18n/boot.js applies the
// language: main.jsx imports it right after that file, ahead of the app.
import { bootTheme } from './theme.js';

bootTheme();
