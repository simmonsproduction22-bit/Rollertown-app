# Iron MMA home-screen concepts

Three design directions for the staff home screen, for Connor to pick from:

- **A. Tale of the Tape**: dark, with big fight-poster numbers and tonight's classes laid out as a fight card.
- **B. Gi**: light and calm, with belt colours for calls, leads, money and members and a timeline of the day.
- **C. Corner**: one to-do list with the action on each card. It follows the phone's light or dark mode.

All three use `sample-data.json`: fictional members, leads, missed calls, billing issues and recovered payments, plus today's classes. The rows follow the shapes of the real tables. Nothing here reads from or writes to Supabase, and nothing here is wired into the app yet.

To regenerate after changing the data or the page:

```bash
node design/home-concepts/generate.mjs
```

This rewrites `sample-data.json`, and builds `home-concepts.html` from `home-concepts.src.html`.
