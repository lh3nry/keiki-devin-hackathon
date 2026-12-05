import type { Database } from "./interface.js";
import { JsonFileDatabase } from "./json-db.js";

export type { Database } from "./interface.js";
export * from "./types.js";
export { JsonFileDatabase } from "./json-db.js";

export interface DatabaseConfig {
  driver: string;
  filePath: string;
}

export function createDatabase(config: DatabaseConfig): Database {
  switch (config.driver) {
    case "json":
      return new JsonFileDatabase(config.filePath);
    default:
      throw new Error(
        `Unsupported DB_DRIVER "${config.driver}". Currently supported: "json".`,
      );
  }
}
