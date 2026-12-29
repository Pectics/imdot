// Map only the synthetic origin to the fixture's pinned HTTPS proxy.
const original = globalThis.fetch;
globalThis.fetch = async (address, options) => {
  const url = new URL(address);
  if (url.origin !== "https://dot.example.invalid" || options.redirect !== "manual") throw new Error();
  return original(
    "https://127.0.0.1:" + process.env.IMDOT_PROXY_TEST_PORT + url.pathname + url.search,
    options,
  );
};
