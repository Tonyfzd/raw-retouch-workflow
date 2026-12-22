# Color grading and detail guide

[简体中文](grading.md) · **English** · [Project home](../README.en.md)

Choose one look for the light in the scene. Add individual corrections for visible problems. The ranges below are starting points for a test frame. The [overcast settings](../agent/recipe.json) document one actual edit.

## Find a recipe

```sh
node cli.js grade
node cli.js grade airshow 白点 涂抹
node cli.js grade portrait 偏色
npm run guide
```

The first command lists the available options. The next two return advice. The last command builds a Chinese reference page at `work/grade.html` where you can select several issues and copy a command. These lookups leave the photos unchanged.

For MCP, call `get_grade` with `{}` to list choices or `{"look":"airshow","issues":["白点","涂抹"]}` to get a recipe. Use the English look IDs below and copy the exact Chinese issue names from the table. Ask your assistant to translate the response into English. The recipes live in [grades.json](../agent/grades.json).

## Set a reference frame

1. Pick a subject and a highlight worth protecting. Look at the direction of the light and keep some shadow on the unlit side.
2. Inspect current settings and masks. Treat signed changes as increments. For example, adding 0.15 EV to +0.40 EV gives +0.55 EV. Treat masking, hue and curve coordinates as target values.
3. Correct white balance and tone, then individual colors. Work locally where possible. Test noise reduction only where you can see noise, and sharpen last.
4. Group a shoot by light and grade one reference frame per group. Revisit exposure, masks, noise reduction and crop for each photo.
5. Compare at matching size and similar brightness. Toggle one change at a time and check both the overall image and actual pixels.

## Choose a look

### Stars & Milky Way (`astro`)

Preserve the colors of bright and faint stars. Hold the horizon lights and leave room for dust lanes in the shadows. Compare adjacent frames to distinguish sensor hot pixels from stars. Check a sky patch without stars for noise.

### Architecture (`architecture`)

Set white balance from a neutral building material. Retain light direction on façades while opening interior shadows. Check repetitive grids, masonry and rooflines for false color or double edges. The preset does not correct perspective.

### Birds & wildlife (`wildlife`)

Protect white plumage and keep dark feathers separated. Adjust green backgrounds gently. Check eyes, feather strands and hair at actual size. Exclude twigs from the noise sample.

### Macro & insects (`macro`)

Preserve specular highlights on wings and dew. Check saturated petals before adding color. Protect the plane of focus and leave bokeh soft. Check antennae and fine veins before accepting any noise reduction.

### Natural color (`natural`)

For travel and documentary photos, check neutral whites and midtones first. If the image feels dull and highlights have room, try Whites +4 to +10 and Vibrance +5 to +12. If the subject still blends into the background, try a local lift of 0.10–0.25 EV. Keep separation in dark tones.

### Backlit airshow (`airshow`)

Protect sky detail. Start with Shadows +10 to +25 and lift the subject in small 0.15 EV steps. Check the dark areas after each change. Try Sharpening Masking at 80–95 and watch whether fine lines survive. Back off if bright outlines appear. Inspect a smooth shadow for speckles before applying any more texture.

### Overcast light (`overcast`)

Remove any green cast while keeping the cool feel of the day. If highlights allow it, try Exposure +0.15 to +0.35 EV and a gentle S-curve. Try Vibrance +8 to +16. Limit Dehaze +2 to +5 to hazy distant areas. Keep the clouds clean and the shadows under the subject visible.

### Natural portrait (`portrait`)

Protect forehead highlights. Use a feathered mask to lift deep eye sockets by 0.10–0.25 EV. For orange skin, check white balance before reducing orange saturation by 3–8. Try local Texture down to −5, keeping eyelashes and hair outside the mask. Check every face in a group for skin color and pore detail.

### Landscape depth (`landscape`)

Use rocks or water to check color casts. Keep the natural difference between warm and cool light. Reduce distracting yellow or green saturation by 5–12 and try lowering blue luminance by 3–8. Inspect the sky for noise and the horizon for halos. Preserve the softer contrast of distant hills.

### Warm sunset (`sunset`)

Protect the color gradient around the sun. Try a highlight hue of 35–45 with saturation 4–8. If the shadows need a cooler accent, try hue 215 with saturation 2–5. Check individual color channels for clipping and keep faces believable.

### Night scenes (`night`)

Use a neutral surface under the main light to judge white balance. Keep the sky dark and protect bright signs. Reduce intense neon colors selectively by 5–15. Inspect shadow gradients after lifting them. Sharpen defined edges and leave soft pools of light alone.

### High key (`high-key`)

Separate bright backgrounds from white fabric, paper or clouds that need texture. Try lifting midtones by 0.15–0.30 EV. Brighten the background separately with a feathered mask and keep a few dark accents. Reduce Whites if the subject's outline disappears.

### Soft film (`film`)

Start with a reliable dark reference. On a 0–255 curve, try raising the black output to 3–6 and easing the highlight transition. Keep midtones distinct and reduce distracting greens or blues. Skip the black lift if the original already looks hazy. Check whites and skin before adding warmth.

### Black and white (`mono`)

Save a color snapshot, set the black and white points and shape the midtone curve. Use the monochrome mixer to separate similarly bright colors. Try Orange +5 for skin or Blue −5 to −12 for the sky. Check the silhouette at thumbnail size, then inspect grain and edge halos at 100%.

## Troubleshoot an edit

| Issue argument | Symptom | First check |
| --- | --- | --- |
| `白点` | Bright speckles | Inspect a smooth shadow. Separate reflections from colored noise and luminance grain. Reduce global texture and sharpening before testing RAW denoising. Match brightness when comparing. |
| `涂抹` | Waxy texture | Disable the last smoothing pass or lower its opacity. If RAW denoising already preserves clean fine lines, skip further smoothing. |
| `发灰` | Flat contrast | Check white balance, flare, blacks and midtones. Add modest foreground contrast while preserving atmospheric depth. |
| `偏色` | Color cast | Compare two neutral areas under the same light. Correct a shared shift with white balance. Mask an isolated cast. |
| `过饱和` | Oversaturation | Inspect skin and individual RGB channels. Ease color grading first, then lower the strongest color selectively. |
| `光晕` | Halos | Toggle sharpening, clarity, dehaze and local lifts separately. Refine the responsible mask or lower the layer opacity. |
| `不清晰` | Soft detail | Compare the source for missed focus, doubled edges and lost texture. Sharpen only surviving detail. Check a neighboring frame when available. |
| `色带` | Banding | Compare the 16-bit master and export. Ease curves, dehaze or single-color luminance if present in both. If confined to the export, check compression and color conversion. |

Continue with [Lightroom and Photoshop](editing.en.md) or copy a [task prompt](prompts.en.md).
