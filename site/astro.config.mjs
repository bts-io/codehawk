import sitemap from "@astrojs/sitemap";
import starlight from "@astrojs/starlight";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { sections, rehypeFocusableTables, remarkGuideLinks } from "./scripts/docs-map.mjs";
import { description, ogImage, ogImageAlt, repository, siteUrl, title } from "./site-config.mjs";

export default defineConfig({
  site: siteUrl,
  output: "static",
  publicDir: "../assets",
  trailingSlash: "always",
  build: { inlineStylesheets: "never" },
  markdown: {
    smartypants: false,
    remarkPlugins: [remarkGuideLinks],
    rehypePlugins: [rehypeFocusableTables],
  },
  vite: { plugins: [tailwindcss()] },
  integrations: [
    sitemap({ filter: (url) => new URL(url).pathname !== "/404/" }),
    starlight({
      title,
      description,
      // The brand slot uses public URLs, so the marks keep their approved filenames.
      components: { SiteTitle: "./src/components/DocsSiteTitle.astro" },
      disable404Route: true,
      favicon: "/favicon.ico",
      social: [{ icon: "github", label: `${title} on GitHub`, href: repository }],
      sidebar: sections.map(({ label, pages }) => ({
        label,
        collapsed: true,
        items: pages.map(({ label, slug }) => ({ label, slug })),
      })),
      head: [
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/icon-180.png" } },
        { tag: "meta", attrs: { property: "og:image", content: ogImage } },
        { tag: "meta", attrs: { property: "og:image:alt", content: ogImageAlt } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        { tag: "meta", attrs: { name: "twitter:image", content: ogImage } },
        { tag: "meta", attrs: { name: "twitter:image:alt", content: ogImageAlt } },
      ],
      customCss: ["./src/styles/global.css", "./src/styles/starlight.css"],
    }),
  ],
});
