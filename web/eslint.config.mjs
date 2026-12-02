import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

const eslintConfig = [
  {
    ignores: [
      ".next/**",
      ".next-*/**",
      "next-env.d.ts",
      "public/**",
      "data/**",
      "coverage/**",
      ".agents/**",
      ".claude/**",
      "lib/chain/abi.ts"
    ]
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      eqeqeq: ["error", "always", { null: "ignore" }],
      // A variable that a closure reads before its one assignment cannot become const without moving code.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
      // The typecheck script owns unused code (tsc --noUnusedLocals --noUnusedParameters).
      "@typescript-eslint/no-unused-vars": "off",
      // Escaping would change text that tests read.
      "react/no-unescaped-entities": "off"
    }
  },
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      // Vitest's importOriginal<typeof import("...")>() needs import() type annotations.
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports", disallowTypeAnnotations: false }],
      "@typescript-eslint/no-floating-promises": "error"
    }
  },
  {
    files: ["**/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" }
  },
  {
    // Tests and the registry-vendored hooks.
    files: ["test/**", "hooks/**"],
    rules: { "@next/next/no-img-element": "off", "@typescript-eslint/no-explicit-any": "off" }
  },
  {
    // Tests render without JSX and pass children to createElement as a prop.
    files: ["test/**"],
    rules: { "react/no-children-prop": "off" }
  }
];

export default eslintConfig;
