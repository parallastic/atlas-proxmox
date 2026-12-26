// Exploded view in a 2:1 isometric projection. Coordinates within each face
// are local to that panel so port spacing and the ventilation pitch stay true.
export function rack() {
  const row = (n, draw) => Array.from({ length: n }, (_, i) => draw(i)).join('');
  const paint = (id, colors, dir = 'x2="100%" y2="100%"') =>
    `<linearGradient id="ar-${id}" ${dir}>${colors
      .map((c, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${c}"/>`)
      .join('')}</linearGradient>`;
  const screw = (x, y) => `<use href="#ar-screw" x="${x}" y="${y}"/>`;
  const light = (x, y, color = '#ff8045', size = 1.6) =>
    `<g transform="translate(${x} ${y})" fill="${color}">
      <circle r="${size * 4}" opacity=".32" filter="url(#ar-glow)"/>
      <circle r="${size}"/><circle r="${size / 2}" fill="#fff" opacity=".72"/>
    </g>`;
  const cable = (path, opacity = 1) =>
    `<g fill="none" opacity="${opacity}" stroke-linejoin="round" stroke-linecap="round">
      <path d="${path}" stroke="#ff5819" stroke-width="6" opacity=".42" filter="url(#ar-glow)"/>
      <path d="${path}" stroke="#ff8045" stroke-width="1.5"/>
      <path d="${path}" stroke="#ffd59c" stroke-width=".75" stroke-dasharray="11 59 3 101"/>
    </g>`;
  const face = `<g transform="matrix(1 .5 0 1 103 130)">
    <rect width="238" height="42" fill="url(#ar-front)" stroke="#61656d" stroke-width=".8"/>
    <path d="M1 1H237M3 39H235" stroke="#878c96" opacity=".42"/>
    <rect x="12" y="4" width="214" height="34" fill="#06070a" rx="2" stroke="#343539"/>
    ${row(
      3,
      (i) => `<use href="#ar-drive" x="${15 + i * 45}" y="6"/>
      <use href="#ar-drive" x="${15 + i * 45}" y="22"/>`,
    )}
    ${row(2, (i) => `<use href="#ar-port" x="${153 + i * 18}" y="12"/>`)}
    <rect x="191" y="10" width="10" height="22" fill="#15161a" stroke="#4b4c50" rx="1"/>
    <path d="M194 12v18m4-18v18" stroke="#050506" stroke-width="2"/>
    <circle cx="214" cy="21" r="8" fill="url(#ar-front)" stroke="#44454b"/>
    <circle cx="214" cy="21" r="5" fill="#18191d" stroke="#ff9459" stroke-width="1.5"/>
    <path d="M214 14v7" stroke="#24252a" stroke-width="4"/>
    <path d="M214 15v5" stroke="#ff9459" stroke-width="1.5"/>
    ${row(2, (i) => screw(6 + i * 226, 6) + screw(6 + i * 226, 36))}
    <path d="M6 14v14M232 14v14" stroke="#060607" stroke-width="6" stroke-linecap="round"/>
    <path d="M6 14v14M232 14v14" stroke="#939599" stroke-width="1.5" stroke-linecap="round"/>
  </g>`;
  const side = `<g transform="matrix(1 -.5 0 1 341 249)">
    <rect width="158" height="42" fill="url(#ar-side)" stroke="#53545d" stroke-width=".8"/>
    <path d="M3 4H156M4 38H156M14 5V38M148 5V38" stroke="#07080b"/>
    <path d="M3 1H156M2 40H156" stroke="#878c96" opacity=".32"/>
    ${row(3, (i) => `<rect x="${19 + i * 32}" y="10" width="27" height="23" fill="url(#ar-fins)"/>`)}
    ${row(2, (i) => screw(8 + i * 145, 9) + screw(8 + i * 145, 33))}
    <rect x="117" y="9" width="26" height="24" rx="2" stroke="#55565c" fill="#0a0b0e"/>
    <path d="M121 15h18m-18 12h18" stroke="#a9552c" stroke-width="2"/>
    <path d="M121 15h18m-18 12h18" stroke="#ff9c5c" stroke-width="1"/>
  </g>`;
  const lid = `<g transform="matrix(1 .5 -1 .5 261 51)">
    <rect width="238" height="158" fill="url(#ar-top)" stroke="#71737c"/>
    <rect x="5" y="5" width="228" height="148" fill="none" stroke="#121418"/>
    <rect x="6" y="6" width="226" height="146" fill="none" stroke="#63656c" stroke-width=".6"/>
    ${row(
      2,
      (i) => `<g transform="translate(${12 + 185 * i} 0)">
      ${row(3, (j) => `<rect y="${22 + j * 40}" width="29" height="34" fill="url(#ar-holes)"/>`)}
      ${screw(3, 13)}${screw(3, 145)}
    </g>`,
    )}
    <path d="M47 6v146M191 6v146M48 140H190" stroke="#14161a" fill="none"/>
    <path d="M48 6v134M192 6v146M48 141H190" stroke="#62636b" fill="none" opacity=".5"/>
    <path d="M97 53h44v44H97Z" fill="#15161a" stroke="#60636c"/>
    <path d="M103 59H135v32h-32Z" fill="url(#ar-badge)" stroke="#8b694e"/>
    <path d="M113 69h12v12h-12Z" fill="#303137" stroke="#ffc592"/>
    <path d="M99 102h47V55m-40 53h46V62" stroke="#b7673c" stroke-width="2" fill="none"/>
    ${screw(54, 12)}${screw(184, 12)}${screw(54, 134)}${screw(184, 134)}
  </g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 520" fill="none" aria-hidden="true">
  <defs>
    ${paint('top', ['#24262a', '#45474e', '#2b2e34', '#36373d'])}
    ${paint('front', ['#383b43', '#23262c', '#47494f', '#26272b'])}
    ${paint('side', ['#24272e', '#15161b', '#27272d'])}
    ${paint('bevel', ['#35363c', '#222429', '#17181d'], 'x2="0" y2="100%"')}
    ${paint('badge', ['#ffb576', '#ff7b39', '#cf4e17'])}
    <filter id="ar-glow" x="-200%" y="-200%" width="500%" height="500%">
      <feGaussianBlur stdDeviation="3"/>
    </filter>
    <radialGradient id="ar-fade"><stop offset=".46" stop-color="#fff"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <mask id="ar-soft"><rect width="600" height="520" fill="url(#ar-fade)"/></mask>
    <pattern id="ar-grid" width="48" height="24" patternUnits="userSpaceOnUse">
      <path d="M0 0l48 24M0 24L48 0" stroke="#646874" stroke-width=".55"/>
      <circle cx="24" cy="12" r="1" fill="#a9acb5"/>
    </pattern>
    <pattern id="ar-holes" width="4" height="4" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2.8" r="1.45" fill="#56585f"/><circle cx="2" cy="2" r="1.4" fill="#111216"/>
    </pattern>
    <pattern id="ar-fins" width="4" height="24" patternUnits="userSpaceOnUse">
      <rect width="3" height="24" fill="#414249"/><rect width="2.4" height="24" fill="#060609"/>
    </pattern>
    <g id="ar-screw"><circle r="2" fill="#131519" stroke="#565962"/>
      <path d="M-1.1 1.1L1.1-1.1" stroke="#747782" stroke-width=".8"/></g>
    <g id="ar-drive"><rect width="43" height="14" rx="1" fill="url(#ar-bevel)" stroke="#45464b" stroke-width=".6"/>
      <rect x="3" y="2" width="28" height="10" fill="url(#ar-holes)"/>
      <rect x="34" y="2" width="7" height="10" fill="#101115" rx="1"/>
      <path d="M36 9h3" stroke="#5b5e66"/></g>
    <g id="ar-port"><rect width="15" height="17" rx="1" fill="#07080a" stroke="#696a6d"/>
      <path d="M1 5h2V3h2V1h5v2h2v2h2" stroke="#404047"/>
      <path d="M3 12h9" stroke="#aa794a" stroke-width="3" stroke-dasharray="1 1"/></g>
    <g id="ar-unit">${face}${side}${lid}</g>
  </defs>
  <rect width="600" height="520" fill="url(#ar-grid)" opacity=".52" mask="url(#ar-soft)"/>
  <path d="M103 130V370M261 12V280M341 249V511M499 170V410"
     stroke="#96908c" stroke-dasharray="3 5" stroke-width=".8" opacity=".55"/>
  <path d="M103 376l238 119 158-79" stroke="#ff8045" stroke-width=".9" opacity=".45"/>
  ${cable('M400 149L520 89L480 69L556 31', 0.32)}
  ${cable('M418 158L556 89L516 69L550 52', 0.2)}
  ${light(556, 31, '#ff8045', 1.25)}
  ${row(
    3,
    (i) => `<g transform="translate(0 ${192 - i * 96})">
    <use href="#ar-unit"/>
    <g transform="matrix(1 .5 0 1 103 130)">
      ${row(6, (j) => light(52.5 + (j % 3) * 45, 11 + Math.floor(j / 3) * 16, (i + j) % 4 ? '#72feba' : '#ff914d', 1.25))}
      ${light(161, 32, '#72feba', 1.2)}${light(178, 32, '#72feba', 1.2)}
    </g>
    ${cable('M471 199L531 229L557 216L585 230', 0.95)}
    ${cable('M471 211L531 241L557 228L577 238', 0.45)}
    ${light(471, 199)}${light(585, 230)}
    ${cable('M263.5 230.75L215 255L105 200L19 243', 0.92)}
    ${cable('M281.5 239.75L215 273L105 218L55 243', 0.47)}
    ${light(263.5, 230.75)}${light(281.5, 239.75)}${light(19, 243)}${light(55, 243)}
  </g>`,
  )}
  </svg>`;
}
