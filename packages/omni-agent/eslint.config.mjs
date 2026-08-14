import ts from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

const flatRec = ts.configs["flat/recommended"];
const flatChecked = ts.configs["flat/recommended-type-checked"];

const off = {
  "@typescript-eslint/no-explicit-any": "off",
  "@typescript-eslint/no-unsafe-assignment": "off",
  "@typescript-eslint/no-unsafe-member-access": "off",
  "@typescript-eslint/no-unsafe-call": "off",
  "@typescript-eslint/no-unsafe-argument": "off",
};

export default [
  { ignores: ["dist/", "dist-browser/", "node_modules/", "tests/_*.ts", "*.js", "*.mjs"] },
  ...flatRec,
  {
    files: ["src/**/*.ts"],
    languageOptions: { parser: tsParser, parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    plugins: { "@typescript-eslint": ts },
    rules: { ...flatRec[1]?.rules, ...flatChecked[1]?.rules, ...off,
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/require-await": "error",
      "no-console": "warn",
    },
  },
];
