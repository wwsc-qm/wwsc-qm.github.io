/* Demo mode (no app link in config.js) loads the server code to run in the browser. Kept out of index.html so the page needs no inline script. */
if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec$/.test(String((window.WWSC_CONFIG || {}).apiUrl || '').trim())) document.write('<script src="demo-server.js"><\/script>');
