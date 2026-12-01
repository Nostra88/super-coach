/* SUPERCOACH app bootstrap — loads last known good commit, then patches Profile */
(function(){
  var urls = [
    'https://cdn.jsdelivr.net/gh/Nostra88/super-coach@460e523052f375c5ec176c176cb6706a492478e4/app.js',
    'https://raw.githubusercontent.com/Nostra88/super-coach/460e523052f375c5ec176c176cb6706a492478e4/app.js'
  ];
  function load(i){
    if(i>=urls.length){ console.error('app.js restore failed'); return; }
    var s=document.createElement('script');
    s.src=urls[i];
    s.onerror=function(){ load(i+1); };
    s.onload=function(){
      try {
        window.openSheet = function(id){
          var el=document.getElementById(id);
          if(!el){ console.warn('[openSheet] missing #'+id); return; }
          el.classList.add('open');
        };
        window.closeSheet = function(id){
          var el=document.getElementById(id);
          if(el) el.classList.remove('open');
        };
        window.openSettings = function(){
          openSheet('settingsModal');
          if (typeof applyLang==='function') applyLang();
          var t24=document.getElementById('toggle24h');
          if(t24) t24.checked = typeof clockIs24h!=='undefined' ? clockIs24h : true;
          var tDiag=document.getElementById('toggleDiag');
          if(tDiag) tDiag.checked = localStorage.getItem('sc_diag')!=='0';
          var tSub=document.getElementById('toggleSubBets');
          if(tSub) tSub.checked = localStorage.getItem('sc_subbets')!=='0';
        };
        if (typeof closeSettings==='function') {
          window.closeSettings = function(){ closeSheet('settingsModal'); };
        }
      } catch(e) { console.warn(e); }
    };
    document.head.appendChild(s);
  }
  load(0);
})();
