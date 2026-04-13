import mssql from "mssql";

function getConfig(): mssql.config {
  const host = process.env.MSSQL_HOST || "localhost";
  const port = parseInt(process.env.MSSQL_PORT || "1433");
  const database = process.env.MSSQL_DATABASE || "oms";
  const user = process.env.MSSQL_USER || "sa";
  const password = process.env.MSSQL_PASSWORD || "";
  const trusted = process.env.MSSQL_TRUSTED === "true";

  const config: mssql.config = {
    server: host.split("\\")[0],
    port,
    database,
    options: {
      encrypt: false,
      trustServerCertificate: true,
      enableArithAbort: true,
      instanceName: host.includes("\\") ? host.split("\\")[1] : undefined,
    },
  };

  if (trusted) {
    config.authentication = { type: "ntlm", options: { userName: "", password: "", domain: "" } };
  } else {
    config.authentication = { type: "default", options: { userName: user, password } };
  }

  return config;
}

export const pool = new mssql.ConnectionPool(getConfig());
export const poolConnect = pool.connect();
export { mssql };

function snakeToCamel(str: string): string {
  return str.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

export function mapRow(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[snakeToCamel(key)] = value;
  }
  return result;
}

export function mapRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(mapRow);
}
