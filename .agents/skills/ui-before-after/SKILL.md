---
name: ui-before-after
description: Use when the user asks for before-and-after UI screenshots.
---

# UI before and after

1. Identify the actual revisions to compare. Use current `origin/main` as the default baseline and the PR head as the candidate. Use the working tree when the user asks to see local edits and label it accordingly. Keep the baseline in a separate checkout so the candidate's work stays intact.
2. Check for screenshots of the relevant states from both revisions. [PR Watch](../pr-watch/SKILL.md) explains how to find CI screenshots by commit with `pr-screenshots`. When the states or capture settings differ, run both versions in isolation and capture them with the same viewport, theme, locale, and synthetic data. Match the state that determines which screen appears, such as the account's plan or onboarding progress. Reuse the app's existing local fixtures. Use the device workflow for native screens.
3. Follow the same actions on both versions. Wait for the screen and fonts to load. Capture the first screen and each decision the change affects, including opened menus and relevant branches. Seed the same starting state separately for flows that write data. Show added or removed steps in sequence. Check the images for clipping, missing assets, and private data before sharing.
4. Show the real screenshots side by side in chat, in flow order. In T3 Code, use `html_preview` then `html_render` for the comparison. Label the revisions and link the original PNGs for full-size inspection. Flag any step you could not capture and any fixture difference that changes what appears. Stop the temporary processes you started.
