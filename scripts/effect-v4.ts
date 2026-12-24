type Node = { type: string; name?: string; value?: unknown; parent?: Node };
type FunctionNode = Node & { async: boolean };
type CallNode = Node & {
  callee: Node | (Node & { object: Node; property: Node });
};
type LoopNode = Node & { await: boolean };
type ImportNode = Node & {
  source: { value: string };
  specifiers: readonly { local: { name: string } }[];
};
type RuleContext = {
  report(diagnostic: { node: Node; message: string }): void;
};

const promiseMethods: readonly unknown[] = ["then", "catch", "finally"];
const effectModule = /^effect(?:\/|$)|\/effect\.ts$/u;

export default {
  meta: { name: "effect-v4" },
  rules: {
    "no-native-async": {
      create(context: RuleContext) {
        const effectNames = new Set<string>();
        const report = (node: Node, found: string, instead: string): void =>
          context.report({
            node,
            message: `Replace ${found} with ${instead}.`,
          });
        const checkFunction = (node: FunctionNode): void => {
          if (node.async) report(node, "async functions", "Effect.gen");
        };
        return {
          ArrowFunctionExpression: checkFunction,
          FunctionDeclaration: checkFunction,
          FunctionExpression: checkFunction,
          AwaitExpression: (node: Node) => report(node, "await", "yield*"),
          ForOfStatement(node: LoopNode) {
            if (node.await) report(node, "for await", "an Effect");
          },
          TryStatement: (node: Node) => report(node, "try", "Effect.try"),
          Identifier(node: Node) {
            if (node.name === "Promise" && !node.parent?.type.startsWith("TS"))
              report(node, "Promise", "Effect");
          },
          ImportDeclaration({ source, specifiers }: ImportNode) {
            if (!effectModule.test(source.value)) return;
            for (const { local } of specifiers) effectNames.add(local.name);
          },
          CallExpression(node: CallNode) {
            if (!("object" in node.callee)) return;
            const { object, property } = node.callee;
            if (
              promiseMethods.includes(property.name ?? property.value) &&
              !effectNames.has(object.name ?? "")
            )
              report(node, "Promise methods", "Effect operators");
          },
        };
      },
    },
  },
};
