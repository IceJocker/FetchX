# Privacy and security

- Keep the HTTP and WebSocket service on loopback. Do not expose it through a proxy or forward its port to the internet.
- The default `data/` directory can contain download history, paths, signed URLs and request headers, including credentials for protected files. Set `FETCHX_DATA_DIR` to a private, writable location if needed.
- Keep logs, registry backups, partial downloads and application data out of commits, screenshots and release archives. Replace sensitive URLs and headers with examples before reporting a bug.
- Direct downloads can use browser-supplied request headers. The media tools do not receive browser cookies or authorization headers. Subtitle checks contact the source site. The UI requests fonts and icons from Google Fonts and cdnjs.
- Review [browser registration changes](docs/SETUP.md#optional-browser-integration) before running the installer or launching with synchronization enabled.
- Treat downloaded files as untrusted. A matching checksum confirms that bytes match a digest; it does not establish that a file is safe to run.

For a sensitive issue, use GitHub's **Report a vulnerability** option if enabled. Otherwise, ask the maintainer for a private contact channel without posting sensitive details publicly.
