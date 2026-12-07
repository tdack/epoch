---
title: Archive
---

# Archive

Finished plans, research and audits, kept for the reasons behind the code. The code is the
decision where they differ.

{% assign archived = site.pages | where_exp: "p", "p.path contains 'archive/'" | sort: "title" -%}
{%- for p in archived -%}
{%- unless p.path == "archive/index.md" %}
- [{{ p.title | default: p.name }}]({{ p.url | relative_url }})
{%- endunless -%}
{%- endfor %}
