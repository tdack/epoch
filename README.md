# Epoch docs theme

A Jekyll theme for Epoch's documentation site on GitHub Pages, in the app's design language
(`DESIGN.md` on `main`): cream paper, stone inks, one emerald binding.

This branch holds only the theme. `docs/_config.yml` on `main` loads it with
[jekyll-remote-theme](https://github.com/benbalter/jekyll-remote-theme):

```yaml
remote_theme: tdack/epoch@epoch-jekyll-theme
plugins:
  - jekyll-remote-theme
```

## Site settings the theme reads

| Key | Use |
| --- | --- |
| `title`, `tagline`, `description` | Wordmark, the line under it, and the meta description |
| `epoch_nav` | Section tabs: `title`, `url`, and an optional `match` path prefix that also marks the tab current |
| `epoch_repo`, `epoch_branch`, `epoch_source_dir` | The GitHub link and each page's "View this page's source" link |

## Type size

Body prose is 1rem, a deliberate step up from the app's 0.875rem for long-form reading. Headings keep the app's 1.5rem ceiling.

## Layouts

`default` wraps every page. `page` and `home` are aliases so `jekyll-default-layout` picks the
theme up for Markdown files without front matter.

## Previewing locally

Copy `_layouts`, `_includes`, `_sass` and `assets` into a copy of `docs/`, drop the
`remote_theme` lines from its `_config.yml`, then run `jekyll build --baseurl /epoch`.
