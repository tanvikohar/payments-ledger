import { buildPoolConfig } from "../src/db";

describe("buildPoolConfig", () => {
  const url = "postgres://ledger:p%40ss@db.example.com:5432/ledger";

  it("disable: no TLS", () => {
    expect(buildPoolConfig(url, { mode: "disable" })).toEqual({ connectionString: url, ssl: false });
  });

  it("require: encrypted, certificate not verified", () => {
    expect(buildPoolConfig(url, { mode: "require" }).ssl).toEqual({ rejectUnauthorized: false });
  });

  it("verify-full: certificate and hostname verified, with an optional custom CA", () => {
    expect(buildPoolConfig(url, { mode: "verify-full" }).ssl).toEqual({ rejectUnauthorized: true });
    expect(buildPoolConfig(url, { mode: "verify-full", caCert: "PEM" }).ssl).toEqual({
      rejectUnauthorized: true,
      ca: "PEM",
    });
  });

  it("removes TLS params from the URL so DATABASE_SSL decides, and keeps everything else", () => {
    const withParams = `${url}?sslmode=disable&application_name=ledger&ssl=false&sslrootcert=/x`;
    const config = buildPoolConfig(withParams, { mode: "require" });
    expect(config.connectionString).toBe(`${url}?application_name=ledger`);
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("keeps a percent-encoded password intact", () => {
    expect(new URL(buildPoolConfig(url, { mode: "disable" }).connectionString!).password).toBe("p%40ss");
  });
});
