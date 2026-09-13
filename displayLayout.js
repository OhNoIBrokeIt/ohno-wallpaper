// Mutter logical coordinates are authoritative, including fractional scaling.
const unpack = value => value?.deepUnpack?.() ?? value?.deep_unpack?.() ?? value;
export function monitorsFromState(state) {
    const [, physical, logical, properties] = state;
    const logicalUnits = unpack(properties['layout-mode']) !== 2;
    return logical.flatMap(([x, y, scale, transform, primary, specs], index) => specs.flatMap(([connector]) => {
        const monitor = physical.find(([spec]) => spec[0] === connector);
        const mode = monitor?.[1].find(m => unpack(m[6]['is-current']));
        if (!mode || !(scale > 0)) return [];
        const rotated = transform % 2 === 1;
        const width = rotated ? mode[2] : mode[1], height = rotated ? mode[1] : mode[2];
        return [{index, connector, name: monitor[0][2], primary, scale,
            resolution: `${mode[1]} × ${mode[2]}`,
            geometry: {x, y, width: width / (logicalUnits ? scale : 1), height: height / (logicalUnits ? scale : 1)}}];
    }));
}

export function fitDisplays(displays, width = 720, height = 370, padding = 16) {
    if (!displays.length) return [];
    const left = Math.min(...displays.map(d => d.geometry.x)), top = Math.min(...displays.map(d => d.geometry.y));
    const spanX = Math.max(...displays.map(d => d.geometry.x + d.geometry.width)) - left;
    const spanY = Math.max(...displays.map(d => d.geometry.y + d.geometry.height)) - top;
    const scale = Math.min((width - padding * 2) / Math.max(1, spanX), (height - padding * 2) / Math.max(1, spanY));
    const offsetX = (width - spanX * scale) / 2, offsetY = (height - spanY * scale) / 2;
    return displays.map(d => ({...d,
        rect: {x: offsetX + (d.geometry.x - left) * scale, y: offsetY + (d.geometry.y - top) * scale,
            width: d.geometry.width * scale, height: d.geometry.height * scale}}));
}
