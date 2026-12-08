import { ConfigError, loadConfig } from "../src/config";

const URL_WITH_PASSWORD = "postgres://ledger:s3cret-pw@db.internal:5432/ledger";

describe("loadConfig", () => {
  it("uses development defaults when only DATABASE_URL is set", () => {
    expect(loadConfig({ DATABASE_URL: URL_WITH_PASSWORD })).toEqual({
      nodeEnv: "development",
      host: "0.0.0.0",
      port: 3000,
      databaseUrl: URL_WITH_PASSWORD,
      databaseSsl: { mode: "disable", caCert: undefined },
      databasePoolSize: 10,
    });
  });

  it("requires TLS by default in production", () => {
    const config = loadConfig({ DATABASE_URL: URL_WITH_PASSWORD, NODE_ENV: "production" });
    expect(config.databaseSsl.mode).toBe("require");
  });

  it("lets DATABASE_SSL override the default in either direction", () => {
    expect(
      loadConfig({ DATABASE_URL: URL_WITH_PASSWORD, NODE_ENV: "production", DATABASE_SSL: "disable" }).databaseSsl.mode,
    ).toBe("disable");
    expect(loadConfig({ DATABASE_URL: URL_WITH_PASSWORD, DATABASE_SSL: "verify-full" }).databaseSsl.mode).toBe(
      "verify-full",
    );
  });

  it("reads PORT (Render sets 10000), HOST and pool size from strings", () => {
    const config = loadConfig({
      DATABASE_URL: URL_WITH_PASSWORD,
      PORT: "10000",
      HOST: "127.0.0.1",
      DATABASE_POOL_SIZE: "5",
    });
    expect(config).toMatchObject({ port: 10000, host: "127.0.0.1", databasePoolSize: 5 });
  });

  it("treats empty strings as unset (a blank field in a dashboard)", () => {
    const config = loadConfig({ DATABASE_URL: URL_WITH_PASSWORD, PORT: "", DATABASE_SSL: "", NODE_ENV: "production" });
    expect(config.port).toBe(3000);
    expect(config.databaseSsl.mode).toBe("require");
  });

  it.each([
    ["missing DATABASE_URL", {}, "DATABASE_URL"],
    ["non-Postgres DATABASE_URL", { DATABASE_URL: "mysql://x@y/z" }, "DATABASE_URL"],
    ["PORT that isn't a number", { DATABASE_URL: URL_WITH_PASSWORD, PORT: "abc" }, "PORT"],
    ["PORT 0", { DATABASE_URL: URL_WITH_PASSWORD, PORT: "0" }, "PORT"],
    ["PORT above 65535", { DATABASE_URL: URL_WITH_PASSWORD, PORT: "70000" }, "PORT"],
    ["fractional PORT", { DATABASE_URL: URL_WITH_PASSWORD, PORT: "3000.5" }, "PORT"],
    ["unknown DATABASE_SSL", { DATABASE_URL: URL_WITH_PASSWORD, DATABASE_SSL: "true" }, "DATABASE_SSL"],
    ["pool size 0", { DATABASE_URL: URL_WITH_PASSWORD, DATABASE_POOL_SIZE: "0" }, "DATABASE_POOL_SIZE"],
  ])("rejects %s, naming the variable", (_label, env, variable) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(variable);
  });

  it("lists every problem at once", () => {
    expect(() => loadConfig({ PORT: "abc", DATABASE_SSL: "yes" })).toThrow(
      /DATABASE_URL[\s\S]*PORT|PORT[\s\S]*DATABASE_URL/,
    );
  });

  it("never includes the database password in error messages", () => {
    let message = "";
    try {
      loadConfig({ DATABASE_URL: URL_WITH_PASSWORD, PORT: "abc", DATABASE_SSL: "nope" });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("PORT");
    expect(message).not.toContain("s3cret-pw");
  });
});
