// Only the CLI fixture loads this module. No ChatGPT account or network involved.
globalThis.fetch = async (url, { redirect, signal }) => {
  if (url !== "https://chatgpt.com/oauth/client.json" || redirect !== "error" || !signal)
    throw new Error("Unexpected OAuth fixture request");
  return Response.json({
    client_id: url,
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  });
};
