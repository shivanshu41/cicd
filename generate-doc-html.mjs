import fs from 'node:fs/promises'
import path from 'node:path'

const repoRoot = process.cwd()

const systems = [
  { dir: 'src', title: 'PHC Commerce Storefront (Next.js)' },
  { dir: 'phc_express', title: 'PHC Express API (Node/Express)' },
  { dir: 'phc_commerce_admin', title: 'PHC Commerce Admin Portal (Vite + React)' },
  { dir: '3d-editor-react', title: 'PHC Commerce 3D Editor (React)' },
  { dir: 'functions', title: 'PHC Commerce Firebase Functions Wrapper' }
]

function escapeForTextarea(markdown) {
  // Prevent closing the <textarea> early if a doc ever contains that literal token.
  return markdown.replaceAll('</textarea>', '</text' + 'area>')
}

function buildHtml({ title, markdown }) {
  const safeMarkdown = escapeForTextarea(markdown)

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} - Documentation</title>
    <link rel="preconnect" href="https://cdn.jsdelivr.net" />
    <link rel="preconnect" href="https://cdnjs.cloudflare.com" />
    <link
      rel="stylesheet"
      href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css"
      crossorigin="anonymous"
      referrerpolicy="no-referrer"
    />
    <style>
      :root {
        --bg: #0b1020;
        --panel: #0f1730;
        --text: #e7eaf3;
        --muted: #aab3cf;
        --border: rgba(255, 255, 255, 0.12);
        --accent: #6ea8fe;
        --accent-2: #79e2c0;
        --code-bg: rgba(255, 255, 255, 0.06);
        --shadow: 0 12px 30px rgba(0, 0, 0, 0.35);
        --radius: 14px;
      }

      @media (prefers-color-scheme: light) {
        :root {
          --bg: #f6f7fb;
          --panel: #ffffff;
          --text: #111827;
          --muted: #4b5563;
          --border: rgba(17, 24, 39, 0.12);
          --accent: #2563eb;
          --accent-2: #059669;
          --code-bg: #f3f4f6;
          --shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
        }
      }

      html,
      body {
        height: 100%;
      }

      body {
        margin: 0;
        font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial,
          "Apple Color Emoji", "Segoe UI Emoji";
        background: radial-gradient(1200px 700px at 15% -10%, rgba(110, 168, 254, 0.22), transparent),
          radial-gradient(1000px 600px at 110% 0%, rgba(121, 226, 192, 0.18), transparent),
          var(--bg);
        color: var(--text);
      }

      .app {
        max-width: 1200px;
        margin: 0 auto;
        padding: 22px 16px 40px;
        display: grid;
        grid-template-columns: 320px minmax(0, 1fr);
        gap: 16px;
      }

      @media (max-width: 960px) {
        .app {
          grid-template-columns: 1fr;
        }
      }

      .panel {
        background: color-mix(in srgb, var(--panel) 88%, transparent);
        border: 1px solid var(--border);
        box-shadow: var(--shadow);
        border-radius: var(--radius);
      }

      header {
        grid-column: 1 / -1;
        padding: 16px 18px;
      }

      header .title {
        font-size: 16px;
        font-weight: 700;
        letter-spacing: 0.2px;
        margin: 0;
      }

      header .subtitle {
        margin: 6px 0 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.4;
      }

      aside {
        padding: 12px;
        position: sticky;
        top: 16px;
        height: calc(100vh - 32px);
        overflow: auto;
      }

      @media (max-width: 960px) {
        aside {
          position: relative;
          height: auto;
        }
      }

      .search {
        display: flex;
        gap: 10px;
        padding: 10px;
        border: 1px solid var(--border);
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.04);
        margin-bottom: 10px;
      }

      .search input {
        width: 100%;
        border: 0;
        outline: none;
        background: transparent;
        color: var(--text);
        font-size: 14px;
      }

      .search input::placeholder {
        color: color-mix(in srgb, var(--muted) 75%, transparent);
      }

      .toc {
        margin: 0;
        padding: 0;
        list-style: none;
        font-size: 13px;
      }

      .toc a {
        display: block;
        padding: 7px 10px;
        border-radius: 10px;
        text-decoration: none;
        color: var(--muted);
        border: 1px solid transparent;
      }

      .toc a:hover {
        color: var(--text);
        border-color: var(--border);
        background: rgba(255, 255, 255, 0.04);
      }

      .toc a.active {
        color: var(--text);
        border-color: color-mix(in srgb, var(--accent) 60%, var(--border));
        background: color-mix(in srgb, var(--accent) 16%, transparent);
      }

      .toc .lvl-1 a {
        font-weight: 700;
        color: var(--text);
      }

      .toc .lvl-2 a {
        padding-left: 18px;
      }

      .toc .lvl-3 a {
        padding-left: 28px;
      }

      main {
        padding: 18px 20px;
        overflow: hidden;
      }

      main .content {
        max-width: 880px;
      }

      a {
        color: var(--accent);
      }

      a:hover {
        color: color-mix(in srgb, var(--accent) 75%, var(--accent-2));
      }

      h1,
      h2,
      h3,
      h4 {
        scroll-margin-top: 90px;
      }

      h1 {
        font-size: 26px;
        margin: 8px 0 14px;
      }

      h2 {
        font-size: 18px;
        margin: 22px 0 10px;
        padding-top: 6px;
        border-top: 1px solid var(--border);
      }

      h3 {
        font-size: 15px;
        margin: 18px 0 8px;
      }

      p,
      li {
        line-height: 1.6;
      }

      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono",
          "Courier New", monospace;
        font-size: 0.93em;
        background: var(--code-bg);
        border: 1px solid var(--border);
        border-radius: 8px;
        padding: 2px 6px;
      }

      pre {
        background: var(--code-bg);
        border: 1px solid var(--border);
        border-radius: 12px;
        padding: 12px 14px;
        overflow: auto;
      }

      pre code {
        border: 0;
        padding: 0;
        background: transparent;
      }

      blockquote {
        margin: 12px 0;
        padding: 10px 12px;
        border-left: 3px solid color-mix(in srgb, var(--accent) 65%, transparent);
        background: rgba(255, 255, 255, 0.04);
        border-radius: 10px;
        color: var(--muted);
      }

      hr {
        border: 0;
        border-top: 1px solid var(--border);
        margin: 18px 0;
      }

      .pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: rgba(255, 255, 255, 0.04);
        font-size: 12px;
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <div class="app">
      <header class="panel">
        <p class="title">${title} - Documentation</p>
        <p class="subtitle">
          Renders from embedded Markdown using <span class="pill">marked</span> + <span class="pill">highlight.js</span>.
        </p>
      </header>

      <aside class="panel">
        <div class="search">
          <input id="tocSearch" type="search" placeholder="Filter sections..." />
        </div>
        <ul id="toc" class="toc"></ul>
      </aside>

      <main class="panel">
        <textarea id="markdown" hidden>${safeMarkdown}</textarea>
        <div id="content" class="content"></div>
      </main>
    </div>

    <script
      src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"
      crossorigin="anonymous"
    ></script>
    <script
      src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"
      crossorigin="anonymous"
      referrerpolicy="no-referrer"
    ></script>

    <script>
      const markdown = document.getElementById('markdown').value

      const slugger = new marked.Slugger()
      const renderer = new marked.Renderer()
      renderer.heading = function (text, level, raw) {
        const id = slugger.slug(String(raw ?? text))
        return '<h' + level + ' id=\"' + id + '\">' + text + '</h' + level + '>'
      }

      marked.setOptions({
        gfm: true,
        breaks: false,
        renderer
      })

      document.getElementById('content').innerHTML = marked.parse(markdown)
      document.querySelectorAll('pre code').forEach((el) => window.hljs && hljs.highlightElement(el))

      const tocRoot = document.getElementById('toc')
      const headings = Array.from(document.querySelectorAll('#content h1, #content h2, #content h3'))

      for (const h of headings) {
        const level = Number(h.tagName.slice(1))
        const li = document.createElement('li')
        li.className = 'lvl-' + level
        const a = document.createElement('a')
        a.href = '#' + h.id
        a.textContent = h.textContent || h.id
        li.appendChild(a)
        tocRoot.appendChild(li)
      }

      const tocLinks = Array.from(tocRoot.querySelectorAll('a'))
      const setActive = () => {
        let activeId = null
        for (const h of headings) {
          const top = h.getBoundingClientRect().top
          if (top < 120) activeId = h.id
          else break
        }
        for (const a of tocLinks) a.classList.toggle('active', a.getAttribute('href') === '#' + activeId)
      }
      window.addEventListener('scroll', setActive, { passive: true })
      setActive()

      const search = document.getElementById('tocSearch')
      search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase()
        for (const li of tocRoot.querySelectorAll('li')) {
          const text = li.textContent.toLowerCase()
          li.style.display = !q || text.includes(q) ? '' : 'none'
        }
      })
    </script>
  </body>
</html>
`
}

async function main() {
  for (const system of systems) {
    const markdownPath = path.join(repoRoot, system.dir, 'doc.md')
    const htmlPath = path.join(repoRoot, system.dir, 'doc.html')

    const markdown = await fs.readFile(markdownPath, 'utf8')
    const html = buildHtml({ title: system.title, markdown })

    await fs.writeFile(htmlPath, html, 'utf8')
    console.log(`Wrote ${path.relative(repoRoot, htmlPath)}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
