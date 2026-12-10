import { defineRule } from "@oxlint/plugins";

const MESSAGE =
  "Do not render inline `<style>` JSX elements in web components. Use Tailwind utilities or `index.css` instead.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow inline <style> JSX elements in web source.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "style") {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
