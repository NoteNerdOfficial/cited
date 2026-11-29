import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

// The checks Obsidian's plugin review runs: `npm run lint` before submitting.
export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
    },
    rules: {
      "obsidianmd/no-static-styles-assignment": "error",
      "obsidianmd/prefer-create-el": "warn",
      "obsidianmd/no-unsupported-api": "error",
    },
  },
]);
