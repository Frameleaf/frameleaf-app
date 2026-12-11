<!--
  FL-1082: the SVG filters the Restyle stand-ins use (prototype create-data.mjs LOOK_FILTERS): rough watercolour,
  oil, comic and pencil looks over the person's own photo while they choose. Mounted once wherever Create shows a
  style; a second copy is harmless (the ids match).
-->
<svg class="crt-looks" width="0" height="0" aria-hidden="true" focusable="false">
  <defs>
    <filter id="fl-create-look-watercolour" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feTurbulence type="fractalNoise" baseFrequency="0.03" numOctaves="2" seed="3" result="n" />
      <feDisplacementMap in="SourceGraphic" in2="n" scale="9" xChannelSelector="R" yChannelSelector="G" />
      <feGaussianBlur stdDeviation="1.4" />
      <feComponentTransfer>
        <feFuncR type="discrete" tableValues="0.12 0.3 0.48 0.64 0.8 0.92 1" />
        <feFuncG type="discrete" tableValues="0.12 0.3 0.48 0.64 0.8 0.92 1" />
        <feFuncB type="discrete" tableValues="0.12 0.3 0.48 0.64 0.8 0.92 1" />
      </feComponentTransfer>
    </filter>
    <filter id="fl-create-look-oil" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feTurbulence type="fractalNoise" baseFrequency="0.06" numOctaves="1" seed="8" result="n" />
      <feDisplacementMap in="SourceGraphic" in2="n" scale="6" xChannelSelector="R" yChannelSelector="G" />
      <feMorphology operator="dilate" radius="1.6" />
    </filter>
    <filter id="fl-create-look-comic" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feGaussianBlur stdDeviation="0.7" />
      <feComponentTransfer>
        <feFuncR type="discrete" tableValues="0.05 0.4 0.7 1" />
        <feFuncG type="discrete" tableValues="0.05 0.4 0.7 1" />
        <feFuncB type="discrete" tableValues="0.05 0.4 0.7 1" />
      </feComponentTransfer>
    </filter>
    <filter id="fl-create-look-sketch" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
      <feColorMatrix type="saturate" values="0" result="g" />
      <feComponentTransfer in="g" result="i">
        <feFuncR type="table" tableValues="1 0" />
        <feFuncG type="table" tableValues="1 0" />
        <feFuncB type="table" tableValues="1 0" />
      </feComponentTransfer>
      <feGaussianBlur in="i" stdDeviation="2.4" result="b" />
      <feBlend in="b" in2="g" mode="color-dodge" />
      <feComponentTransfer>
        <feFuncR type="gamma" amplitude="1" exponent="2.6" offset="0" />
        <feFuncG type="gamma" amplitude="1" exponent="2.6" offset="0" />
        <feFuncB type="gamma" amplitude="1" exponent="2.6" offset="0" />
      </feComponentTransfer>
    </filter>
  </defs>
</svg>
