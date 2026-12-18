import { useEffect, useRef } from 'react'
import type { Sample, Topic } from './samples'

const markPath = "M21.77 0H78.23A21.77 21.77 0 0 1 100 21.77V26.13H51.23V100H21.77A21.77 21.77 0 0 1 0 78.23V21.77A21.77 21.77 0 0 1 21.77 0Z"
export function Mark() {
  return <svg viewBox="0 0 100 100" aria-hidden="true" fill="currentColor">
    <path d={markPath}/>
    <path fill="var(--rf-signal)" d="M72.86 46.3H100V100H72.86Z"/>
  </svg>
}

// 纸张和封套的倾角画在画布内。折射取景与屏幕完全同向，玻璃下能看到真正的折痕。
const density = 2.5
function surface(canvas: HTMLCanvasElement, dark: boolean) {
  const g = canvas.getContext('2d')!
  g.setTransform(density,0,0,density,0,0)
  g.clearRect(0,0,canvas.width/density,canvas.height/density)
  const rect = (x:number,y:number,w:number,h:number,r:number) => {
    g.beginPath(); g.roundRect(x,y,w,h,r)
  }
  const cast = (y:number,opacity:number,blur=18) => {
    g.shadowColor = dark ? `rgba(6, 10, 27, ${opacity*1.5})` : `rgba(75, 33, 19, ${opacity})`
    g.shadowBlur = blur*density; g.shadowOffsetY = y*density
    g.fill(); g.shadowColor = 'transparent'
  }
  return {g,rect,cast}
}
type Pen = CanvasRenderingContext2D

function sleeve(canvas:HTMLCanvasElement, topic:Topic, dark:boolean) {
  const {g,rect,cast} = surface(canvas,dark)
  g.save()
  g.translate(85,24); g.rotate(({notes:.198,email:.138,weekly:.186,reminder:.165})[topic])
  const coral = g.createLinearGradient(0,15,185,280)
  coral.addColorStop(0,'#ff7849'); coral.addColorStop(.33,'#ff461b'); coral.addColorStop(1,'#e4270d')
  g.fillStyle=coral
  rect(0,0,280,335,24); cast(12,.22)
  g.clip()
  // 阳光照亮每道凹槽的左缘，深浅随槽内位置连续变化。
  const groove = g.createLinearGradient(0,0,11,0)
  for(const [i,color] of ['#8a100569','#ffebbd87','#ffe2a847','#fca66b29','#ff915018','#c7240c03','#ae17061e','#7c100244'].entries()) groove.addColorStop(i/7,color)
  for (let i=17;i<=226;i+=11) {
    g.save(); g.translate(i,0); g.fillStyle=groove; g.fillRect(0,0,11.25,342);g.restore()
  }
  const rim=g.createLinearGradient(0,0,200,100)
  rim.addColorStop(0,'#ffefccda');rim.addColorStop(1,'#ffd6b276')
  g.strokeStyle=rim;g.lineWidth=3;g.stroke()
  // 同一枚 P 印记，用反向的两次套印形成压凹的边。
  const seal = new Path2D(markPath)
  seal.rect(72.86,46.3,27.14,53.7)
  g.translate(238,19);g.scale(.249,.249)
  g.fillStyle='#ffdaa4db';g.translate(0,4);g.fill(seal)
  g.fillStyle='#9e1f0c';g.translate(0,-6);g.fill(seal)
  g.fillStyle='#de330f';g.translate(0,5);g.fill(seal)
  g.restore()
}

// 一只绕到纸背的拉丝金属回形针，内外两道亮边在棱面处变细。
function clip(g:Pen) {
  const wire = new Path2D('M 4 -1 V -8 C 4 -23 25 -23 25 -8 V 36 C 25 49 8 49 8 36 V -2 C 8 -11 19 -11 19 -2 V 31')
  g.save();g.translate(7,1);g.rotate(-.073);g.lineCap='round'
  g.shadowColor='#311b0b7d';g.shadowBlur=3.8*density;g.shadowOffsetY=2.4*density
  g.strokeStyle='#716b69';g.lineWidth=3.85;g.stroke(wire);g.shadowColor='transparent'
  const metal=g.createLinearGradient(0,-19,21,45)
  for(const [i,c] of ['#fffef9','#888583','#e1dfdb','#fffefe','#bebabb','#f3efec','#999494','#fff'].entries()) metal.addColorStop(i/7,c)
  g.strokeStyle=metal;g.lineWidth=2.94;g.stroke(wire)
  g.strokeStyle='#ffffffcc';g.lineWidth=1;g.translate(-.7,-.55);g.stroke(wire)
  g.restore()
}

function details(g: Pen, topic:Topic, dark:boolean) {
  g.save()
  const rule=dark?'#c3cde739':'#554c4632'
  if(topic==='email') {
    // 航空信封的红蓝滚边和从两侧折入的封口。
    for(let i=-4;i<26;i++) {
      g.fillStyle=i%2?'#f14a32':'#487bb9';g.fill(new Path2D(`M${i*20} 0h12l-5 6h-12Z`))
    }
    g.fillStyle=dark?'#999fca3b':'#b9936938';g.fill(new Path2D('M0 107 L200 222 L410 107 V230 L0 243 Z'))
    g.strokeStyle=rule;g.lineWidth=1.4;g.stroke(new Path2D('M0 109 L185 208 Q203 220 221 207 L410 109 M-10 298 L153 190'))
  } else if(topic==='reminder') {
    g.fillStyle=dark?'#ff7a6144':'#ff69411d';g.fillRect(0,0,410,56)
    g.fillStyle=rule
    for(let j=0;j<3;j++)for(let i=0;i<7;i++) {
      g.beginPath();g.roundRect(21+i*54,122+j*50,42,39,7);g.fill()
    }
  } else {
    g.fillStyle=rule;g.fillRect(0,105,412,1)
    if(topic==='weekly') {
      g.fillStyle=dark?'#b7bbe435':'#97692b30'
      for(let i=0;i<26;i++)for(let j=0;j<11;j++) g.fillRect(22+i*14.5,116+j*15,1.8,1.8)
      g.lineWidth=7;g.lineJoin='round';g.lineCap='round';g.strokeStyle=dark?'#ff8f704f':'#ee58264b';g.stroke(new Path2D('M28 240 L96 196 L149 208 L232 148 L292 170 L363 123'))
    } else {
      g.fillStyle=dark?'#f888674f':'#e8775244';g.fillRect(31,57,1,286)
      g.fillStyle=rule
      for(let i=1;i<8;i++)g.fillRect(0,105+i*28,410,1)
      for(const [i,w] of [310,240,265,213,86].entries()) {g.beginPath();g.roundRect(43,118+i*28,w,4.5,2.25);g.fill()}
    }
  }
  g.restore()
}

function memo(canvas:HTMLCanvasElement, sample: Sample, dark:boolean) {
  const {g, rect, cast} = surface(canvas, dark)
  const topic=sample.value
  g.save()
  g.translate(32,103);g.rotate(-.124)
  const edge=412, fold=31
  if(topic==='notes') {
    g.beginPath();g.moveTo(19,0);g.lineTo(edge-fold,0);g.lineTo(edge,fold);g.lineTo(edge,304)
    g.arcTo(edge,324,edge-20,324,20);g.lineTo(20,324);g.arcTo(0,324,0,304,20);g.lineTo(0,20);g.arcTo(0,0,20,0,20);g.closePath()
  } else rect(0,0,edge,324,18)
  const fill = g.createLinearGradient(0,0,114,306)
  fill.addColorStop(0,dark?'#494e62':'#fffffd');fill.addColorStop(1,dark?'#2c3549':'#fff3e5')
  g.fillStyle=fill;cast(10,.2)
  g.strokeStyle=dark?'#ffffff2e':'#ffffff';g.lineWidth=1;g.stroke()
  g.save();g.clip(); details(g,topic,dark)
  if(topic==='notes') {
    const corner=g.createLinearGradient(edge,0,edge-17,26)
    corner.addColorStop(0,dark?'#afafb6':'#ffccaa');corner.addColorStop(.65,dark?'#595f76':'#e8ded2');corner.addColorStop(1,dark?'#797e95':'#fff')
    g.fillStyle=corner;g.beginPath();g.moveTo(edge-fold,0);g.lineTo(edge,fold);g.arcTo(edge-fold,fold,edge-fold,0,9);g.closePath();cast(3,.23,7)
  }
  g.restore()
  if(topic==='notes')clip(g)
  if(topic==='weekly'||topic==='reminder') {
    const loops = topic==='weekly'?10:2
    for(let i=0;i<loops;i++) {
      const x=32+i*347/(loops-1)
      g.fillStyle='#28283480';rect(x-5,6,10,9,4);g.fill()
      const gloss=g.createLinearGradient(x-4,0,x+4,0)
      gloss.addColorStop(0,'#4c474c');gloss.addColorStop(.38,'#f8f2e6');gloss.addColorStop(1,'#8f8581')
      g.fillStyle=gloss;rect(x-3.7,-12,7.4,25,4);cast(1,.22,2)
    }
  }
  g.restore()
}

export function Stationery({sample, dark}: {sample: Sample; dark: boolean}) {
  const cover = useRef<HTMLCanvasElement>(null)
  const paper = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    sleeve(cover.current!, sample.value, dark)
    memo(paper.current!, sample, dark)
  }, [sample,dark])
  return <>
    <canvas className="sleeve" aria-hidden="true" ref={cover} width={400*density} height={440*density} />
    <canvas className="stationery" aria-hidden="true" ref={paper} width={510*density} height={480*density} />
  </>
}
