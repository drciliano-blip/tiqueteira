import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Regra do CLAUDE.md: "src/domain/ é puro: não importa banco, rede nem SDK".
  // Aqui ela deixa de ser pedido e passa a falhar no lint (e no CI).
  // Exceção nova = mudança de arquitetura: registre em docs/decisoes.md.
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "postgres", message: "src/domain é puro: sem banco." },
            { name: "server-only", message: "src/domain é puro: roda em qualquer lugar." },
          ],
          patterns: [
            {
              group: ["@/db", "@/db/*", "drizzle-orm", "drizzle-orm/*"],
              message: "src/domain é puro: acesso a banco fica em src/lib.",
            },
            {
              group: ["next", "next/*", "react", "react-dom", "node:*"],
              message: "src/domain é puro: sem framework nem APIs do Node.",
            },
            {
              group: [
                "@/lib/*",
                "!@/lib/money",
                "!@/lib/datas",
                "!@/lib/payments",
                "@/lib/payments/*",
                "!@/lib/payments/types",
              ],
              message:
                "src/domain só usa os auxiliares puros @/lib/money, @/lib/datas e @/lib/payments/types.",
            },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
