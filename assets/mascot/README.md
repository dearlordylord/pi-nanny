# RoboNanny brand assets

The blue plush bunny is RoboNanny's mascot. `bunny.svg` is the editable vector master. It has five flat colors, ordinary SVG paths and strokes, and an accessible title and description.

| File | Use |
| --- | --- |
| `bunny.svg` | README and scalable illustrations |
| `bunny-preview.png` | Transparent 512 px mascot export |
| `icon.png` | Transparent 128 px square icon |
| `icon-32.png` | Transparent 32 px icon |
| `social-preview.png` | 1280 × 640 repository preview card |

Use the name **RoboNanny** in prose, `robonanny` for the repository and package, and `nanny` for the command. The tagline is "Goal supervision for coding agents." Keep the bunny's outline, floppy ear, collar, and red gag when resizing it.

The palette is blue `#59a1db`, pink `#fb98ac`, cream `#fbe9cb`, red `#fc2827`, and near-black `#070707`. Backgrounds should leave the black outline visible.

Export the master with librsvg:

```sh
rsvg-convert -w 512 -h 512 -o bunny-preview.png bunny.svg
rsvg-convert -w 128 -h 128 -o icon.png bunny.svg
rsvg-convert -w 32 -h 32 -o icon-32.png bunny.svg
```

Upload `social-preview.png` in the repository's Settings page under Social preview. The card follows [GitHub's social preview requirements](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview).
