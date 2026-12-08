import landmarks from "./monthly-bot-landmarks.json";

/* Image-driven 2D rig. Keeps the original monthly illustration as the texture. */
const clamp = (x, a, b) => Math.max(a, Math.min(x, b));
const vs =
  "attribute vec2 p;varying vec2 uv;void main(){uv=vec2(.5+p.x*.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}";
const fs = `precision mediump float;
uniform sampler2D pic; uniform vec4 expression; uniform vec2 shift; uniform vec2 le; uniform vec2 re; uniform vec2 lips;
varying vec2 uv;
float region(vec2 p,vec2 c,vec2 r){vec2 d=(p-c)/r;return exp(-dot(d,d)*2.1);}
float eyeFold(vec2 p,vec2 c){
 float d=p.y-c.y;float a=abs(d);float x=1.-smoothstep(20.,40.,abs(p.x-c.x));
 float b=a<3. ? a*5.7 : (a<42. ? mix(17.1,42.,(a-3.)/39.) : a);
 return (sign(d)*b-d)*x;
}

void main(){
 vec2 p=uv*627.;float face=region(p,(le+re)*.5,vec2(212.,248.));
 vec2 q=p-face*shift-vec2(-(p.y-le.y)*.017,(p.x-lips.x)*.017)*face*expression.w;
 q.y+=(eyeFold(q,le)+eyeFold(q,re))*expression.y;
 float mouth=region(q,lips,vec2(38.,24.));
 q+=(q-lips)*mouth*vec2(expression.z,expression.x);
 gl_FragColor=texture2D(pic,clamp(q/627.,.002,.998));
}`;
/** @param {{portrait: HTMLImageElement, face: HTMLCanvasElement, month: string}} elements */
export function attachSprite({ portrait, face, month }) {
  const anchors = landmarks[month];
  if (!anchors) throw Error("Missing monthly sprite landmarks");
  if (!portrait.complete || !portrait.naturalWidth)
    throw Error("Chưa tải xong sprite");
  const g = face.getContext("webgl", {
    alpha: false,
    antialias: false,
    preserveDrawingBuffer: false,
    powerPreference: "low-power",
  });
  if (!g) throw Error("WebGL unavailable");
  face.width = face.height = 480;
  g.viewport(0, 0, 480, 480);

  const v = g.createShader(g.VERTEX_SHADER);
  const f = g.createShader(g.FRAGMENT_SHADER);
  const p = g.createProgram();
  const buf = g.createBuffer();
  const tex = g.createTexture();
  let disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    g.deleteTexture(tex);
    g.deleteBuffer(buf);
    g.deleteProgram(p);
    g.deleteShader(v);
    g.deleteShader(f);
    if (!g.isContextLost()) g.getExtension("WEBGL_lose_context")?.loseContext();
  }

  function compile(shader, source) {
    g.shaderSource(shader, source);
    g.compileShader(shader);
    if (!g.getShaderParameter(shader, g.COMPILE_STATUS))
      throw Error(g.getShaderInfoLog(shader));
  }

  try {
    if (!v || !f || !p || !buf || !tex) throw Error("WebGL allocation failed");
    compile(v, vs);
    compile(f, fs);
    g.attachShader(p, v);
    g.attachShader(p, f);
    g.linkProgram(p);
    if (!g.getProgramParameter(p, g.LINK_STATUS))
      throw Error(g.getProgramInfoLog(p));
    g.useProgram(p);
    g.bindBuffer(g.ARRAY_BUFFER, buf);
    g.bufferData(
      g.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      g.STATIC_DRAW,
    );
    const attr = g.getAttribLocation(p, "p");
    g.enableVertexAttribArray(attr);
    g.vertexAttribPointer(attr, 2, g.FLOAT, false, 0, 0);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, portrait);
    if (g.getError() !== g.NO_ERROR) throw Error("WebGL texture upload failed");
    const [leftX, leftY, rightX, rightY, mouthX, mouthY] = anchors;
    g.uniform2f(g.getUniformLocation(p, "le"), leftX, leftY);
    g.uniform2f(g.getUniformLocation(p, "re"), rightX, rightY);
    g.uniform2f(g.getUniformLocation(p, "lips"), mouthX, mouthY);

    const expr = g.getUniformLocation(p, "expression"),
      shift = g.getUniformLocation(p, "shift");
    return {
      draw({ jaw = 0, blink = 0, tilt = 0, x = 0, y = 0 } = {}) {
        if (disposed || g.isContextLost()) return false;
        g.uniform4f(
          expr,
          0.48 - clamp(jaw, 0, 1) * 0.95,
          clamp(blink, 0, 1),
          -0.045 - clamp(jaw, 0, 1) * 0.03,
          tilt,
        );
        g.uniform2f(shift, x, y);
        g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
        return !g.isContextLost();
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

const smooth = (a, b, t) => {
  const u = clamp((t - a) / (b - a), 0, 1);
  return u * u * (3 - 2 * u);
};
const swell = (t, a, b, c, d) => smooth(a, b, t) * (1 - smooth(c, d, t));

export function pose(t, wall, jaw, quiet = false) {
  if (quiet) return { jaw: 0, blink: 0 };
  const blinkAt = t > .001 ? [.7, 2.82, 5.46, 7.51, 9.23] : [Math.floor(wall / 4.2) * 4.2 + 1.9];
  const blink = Math.max(0, ...blinkAt.map(v => 1 - Math.abs((t > .001 ? t : wall) - v) / .110));
  const nod = .8 * Math.sin(wall * 1.1) + (jaw * 2.7) + 3.6 * swell(t, 4.0, 4.28, 4.51, 4.88);
  return { jaw, blink, tilt: Math.sin(wall * .89) * .48, x: Math.sin(wall * .93) * 4.1, y: nod };
}
