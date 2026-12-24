import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: import.meta.dirname });

/** Rules with a reason. Each message says what to do instead. */
const EVERYWHERE = [
  {
    selector: "CallExpression[callee.object.name='console']:not(FunctionDeclaration[id.name='log'] *)",
    message: "Use log() from lib/server/http.ts. On a page, tell the person instead."
  },
  {
    selector: "CallExpression[callee.name='log'] MemberExpression[property.name=/^(message|stack|details)$/]",
    message: "An error's text can hold keys and addresses of nodes. Log kindOf(error)."
  },
  {
    selector:
      "CallExpression[callee.property.name=/^(getLogs|getContractEvents|getFilterLogs|createEventFilter|createContractEventFilter|watchEvent|watchContractEvent)$/]",
    message:
      "Public nodes only have the events of the last 10,000 blocks, about 33 hours, and there is no database to keep older ones in. Read what the contract returns now. For the last day alone, switch this off for that one line and say so."
  },
  {
    selector:
      "MemberExpression[object.object.name='process'][object.property.name='env'][property.name=/^NEXT_PUBLIC_.*(KEY|SECRET|TOKEN|PASSWORD|PRIVATE)/]",
    message: "Everyone can read a NEXT_PUBLIC_ setting. A secret must not have that prefix."
  },
  {
    selector:
      "Literal[value=/^0x[0-9a-fA-F]{40}$/]:not(Program:has(Identifier[name='NETWORKS']) *):not(Program:has(Identifier[name='UNSUITABLE']) *)",
    message: "Contract addresses belong in NETWORKS in lib/raffle/deployments.ts."
  }
];

const eslintConfig = [
  {
    ignores: [".next/**", ".next-*/**", "next-env.d.ts", "public/**"]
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
    files: ["app/**", "components/**", "lib/**"],
    rules: { "no-restricted-syntax": ["error", ...EVERYWHERE] }
  },
  {
    // What runs in a visitor's browser. It asks LABx's own API and the wallet, and nobody else.
    files: ["components/**", "lib/site/**", "lib/wallet/**", "lib/raffle/**", "lib/drawing/**"],
    ignores: ["lib/raffle/api.ts"],
    rules: {
      "no-restricted-globals": ["error", { name: "fetch", message: "Pages only ask LABx's own API: callApi in lib/raffle/api.ts." }],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "viem",
              importNames: ["createPublicClient", "http", "webSocket"],
              message: "Pages never ask a node. Add a route to lib/raffle/api.ts and read the chain in lib/server."
            }
          ],
          patterns: [
            { group: ["@/lib/server/*", "**/lib/server/*"], message: "This runs in the browser. Add a route to lib/raffle/api.ts." }
          ]
        }
      ],
      "no-restricted-syntax": [
        "error",
        ...EVERYWHERE,
        {
          selector: "Property[key.name=/^(gas|gasLimit|gasPrice|maxFeePerGas|maxPriorityFeePerGas)$/]",
          message: "The wallet decides about gas and fees. Leave them out."
        }
      ]
    }
  },
  {
    files: ["components/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...EVERYWHERE,
        {
          selector:
            "VariableDeclarator[init.callee.name='useState'] > ArrayPattern > Identifier:first-child[name=/^(is)?(busy|loading|pending|sending|saving|asking|waiting|problem|error|failed|trouble)$/i]",
          message:
            "Two such states can contradict each other. useTask() in lib/site/task.ts holds idle, busy or a problem in one value, and useLive() does it for what a page reads."
        },
        {
          selector: "MemberExpression[object.name=/^(error|cause|e|err)$/][property.name='message']",
          message:
            "An error's own text can be too technical to show. Show words(error) from lib/trouble.ts, and throw a Trouble in words for people."
        }
      ]
    }
  },
  {
    files: ["lib/server/**", "app/api/**"],
    ignores: ["lib/server/mail.ts", "lib/server/opensea.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "The server only opens addresses that are written into its source: see mail.ts and opensea.ts." }
      ]
    }
  },
  {
    files: ["**/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" }
  },
  {
    files: ["test/**"],
    rules: { "@next/next/no-img-element": "off", "@typescript-eslint/no-explicit-any": "off" }
  },
  {
    // Tests render without JSX and pass children to createElement as a prop.
    files: ["test/**"],
    rules: {
      "react/no-children-prop": "off",
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='waitForTransactionReceipt']",
          message: "It can overlook the block it waits for, and then the test hangs. Use receipt() or mined() of the test chain."
        }
      ]
    }
  }
];

export default eslintConfig;
