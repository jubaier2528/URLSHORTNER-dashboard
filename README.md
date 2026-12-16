# URL Shortener

This service runs the URL shortener on Render and stores links in its persistent SQLite database.

## Admin dashboard

The dashboard is available at `https://coverpaths.online/dashboard`. It lets you:

- See the total number of short links and review their destination URLs.
- Create new short links.
- Edit or delete existing short links.

To enable dashboard login on Render, set these environment variables for the web service:

- `DASHBOARD_ENABLED=true`
- `DASHBOARD_PASSWORD` to a strong, unique password

Keep `DASHBOARD_PASSWORD` in Render's environment settings. Never commit it to this repository. Dashboard sessions expire after eight hours, and the dashboard includes a Log out button.
