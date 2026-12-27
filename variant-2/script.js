(function(){
'use strict';
var d=document,r=d.documentElement;
function $(s,c){return(c||d).querySelector(s)}
function $$(s,c){return[].slice.call((c||d).querySelectorAll(s))}
function lock(on){r.classList.toggle('is-locked',!!on)}
var dlg=d.getElementById('toc-dialog'),op=$('[data-toc-open]');
if(dlg&&op&&dlg.showModal){
var inner=$('.toc__inner',dlg),xb=$('[data-toc-close]',dlg);
var close=function(back){
if(!dlg.open)return;
dlg.close();lock(false);
if(back)op.focus();
};
op.addEventListener('click',function(){dlg.showModal();lock(true);if(xb)xb.focus()});
if(xb)xb.addEventListener('click',function(){close(true)});
dlg.addEventListener('click',function(e){if(e.target===dlg||e.target===inner)close(true)});
dlg.addEventListener('cancel',function(e){e.preventDefault();close(true)});
dlg.addEventListener('close',function(){lock(false)});
$$('a[href^="#"]',dlg).forEach(function(a){
a.addEventListener('click',function(){
var t=d.getElementById(a.getAttribute('href').slice(1));
dlg.close();lock(false);
if(t){t.setAttribute('tabindex','-1');requestAnimationFrame(function(){t.focus({preventScroll:true})})}
});
});
}
var links=$$('.rail__link'),cur=null;
var halls=links.map(function(a){return d.getElementById(a.getAttribute('href').slice(1))}).filter(Boolean);
function activate(id){
if(cur===id)return;
cur=id;
links.forEach(function(a){
var on=a.getAttribute('href')==='#'+id;
a.classList.toggle('is-active',on);
if(on)a.setAttribute('aria-current','location');else a.removeAttribute('aria-current');
});
}
if(halls.length&&'IntersectionObserver'in window){
var io=new IntersectionObserver(function(es){
es.forEach(function(e){if(e.isIntersecting)activate(e.target.id)});
},{rootMargin:'-30% 0px -58% 0px'});
halls.forEach(function(h){io.observe(h)});
}
var bar=$('.progress__bar'),queued=false;
function paint(){
queued=false;
if(!bar)return;
var max=r.scrollHeight-r.clientHeight,p=max>0?Math.min(1,Math.max(0,r.scrollTop/max)):0;
bar.style.transform='scaleX('+p.toFixed(4)+')';
}
function onScroll(){if(!queued){queued=true;requestAnimationFrame(paint)}}
window.addEventListener('scroll',onScroll,{passive:true});
window.addEventListener('resize',onScroll);
paint();
})();
