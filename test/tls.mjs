import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export function localTls(t, altNames = "DNS:localhost,DNS:callback.imdot.test,IP:127.0.0.1") {
  const dir = mkdtempSync(resolve(".test-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = join(dir, "cert.pem"),
    file = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=" + altNames,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-keyout",
      file,
      "-out",
      cert,
    ],
    { stdio: "ignore", env: { PATH: process.env.PATH, HOME: dir } },
  );
  const client = new URL("./tls-client.mjs", import.meta.url);
  client.searchParams.set("fixture", dir);
  return {
    dir,
    client: "--import=" + client.href,
    tls: { key: readFileSync(file), cert: readFileSync(cert) },
  };
}
