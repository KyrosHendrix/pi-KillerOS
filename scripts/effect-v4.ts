type Node = { type: string; name?: string };
type FunctionNode = Node & { async: boolean };
type MemberNode = Node & { object: Node; property: Node };
type CallNode = Node & { callee: Node | MemberNode };
type LoopNode = Node & { await: boolean };
type RuleContext = {
  report(diagnostic: { node: Node; message: string }): void;
};

const promiseMethods = new Set(["then", "catch", "finally"]);

function usesPromise({ callee }: CallNode): boolean {
  if (!("object" in callee)) return false;
  const { object, property } = callee;
  return (
    object.name === "Promise" ||
    (object.name !== "Effect" && promiseMethods.has(property.name ?? ""))
  );
}

export default {
  meta: { name: "effect-v4" },
  rules: {
    "no-native-async": {
      create(context: RuleContext) {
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
          NewExpression(node: CallNode) {
            if (node.callee.name === "Promise")
              report(node, "new Promise", "Effect.callback");
          },
          CallExpression(node: CallNode) {
            if (usesPromise(node))
              report(node, "Promise methods", "Effect operators");
          },
        };
      },
    },
  },
};
