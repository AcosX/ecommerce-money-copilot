(function(){
  'use strict';
  const M=window.EmcCompanion,G=window.EmcGame,S=window.EmcTutorialSave,C=window.EmcCopilot,K=window.EmcSky,$=id=>document.getElementById(id);
  const sceneURL=new URL('./emc-shop-scene.js',document.currentScript.src);sceneURL.search=new URL(document.currentScript.src).search;
  const audio=window.EmcAudio.create(),juice=window.EmcJuice.create();
  const store=S.createStore(()=>window.localStorage),loaded=store.load();
  let journey=null,companionFeedback=null,companionQuote='',perkExpanded=false,companionSaveOk=true;
  const guidedPrompts=new Set(),eventMessages=new Map();let pendingReport=null;
  const companionScope=()=>String(window.EmcSession?.current()?.player?.id||'guest')+':'+String(journey?.summary().project_id||'local')+(serverAgentProject()==='guest'?':guest-ai':'');
  const companionStore=M.createStore({getItem:key=>window.localStorage.getItem(key),setItem:(key,value)=>window.localStorage.setItem(key,value)},companionScope);

  let tutorial=loaded.data;
  const rawGame=tutorial.levels.L1.exercise_result.shop_game_v1;
  let game=G.normalize(rawGame),panel=null,tab='main',activeTask=null,answer=null,feedback=null,selected=null,toastTimer,bagTab='wall',paintDrag=null,paintUndo=null;
  let chatWasCloud=false,localChatHistory=game.npc_chat;
  const partnerName=()=>game.companion_name;
  const growthStage=()=>journey?journey.progress().stage-1:G.stage(game);
  const mainTask=()=>{if(!journey)return G.current(game);const current=journey.progress().current;return current?{id:current.id,name:current.title,topic:current.topic}:{id:'L6',name:'查看六关审核结果',topic:'训练进度'};};
  const futureGame=rawGame&&rawGame.schema_version>1;
  let npcState=null,conversation=false,sending=false,bubbleUntil=0,bubbleKind=null,lastReminderAt=performance.now()-28000,replyController=null,speechEpoch=0;
  let homeScene=null,homeStage=0,homeToken=0,homeReady=Promise.resolve(),preferLite=false,sceneSkipped=false;
  const sceneDiagnostics=window.EmcSceneDiagnostics=[];
  function recordSceneError(error,quality,phase){
    const message=String(error?.message||error||'unknown').slice(0,400);
    const code=/webgl|graphics|context|shader|显卡/i.test(message)?'GPU':/time.?out|超时/i.test(message)?'TIMEOUT':/fetch|network|http|请求/i.test(message)?'NETWORK':/texture|image|bitmap|贴图|解码/i.test(message)?'TEXTURE':'SCENE';
    sceneDiagnostics.push({time:new Date().toISOString(),code,quality,phase,message});
    if(sceneDiagnostics.length>8)sceneDiagnostics.shift();
    console.error('[EMC scene '+code+'] '+phase+' ('+quality+'):',error);
    return code;
  }
  const mail=window.EmcMissionMail.create({sound:n=>audio.play(n),hold:value=>{const guide=homeScene?.guide;if(!guide)return null;guide.setHoldingLetter(value);const status=guide.status(true);return value&&status.visible?{...status.screen,delay:1600}:null;},locate:()=>homeScene?.guide?.letterScreen()});
  function sceneLoading(context){
    finishConversation();npcState=null;$('npcAnchor').hidden=true;updateChatAvailability();
    $('scene').dataset.loading=context;$('scene').setAttribute('aria-busy','true');$('sceneLoader').hidden=false;$('sceneLoader').dataset.state='loading';delete $('sceneLoader').dataset.errorCode;$('retryScene').hidden=true;
    $('sceneLoadTitle').textContent='正在打开你的小店';$('sceneLoadHint').textContent='正在准备岛屿与店铺…';
  }
  function sceneLoaded(){delete $('scene').dataset.loading;$('scene').setAttribute('aria-busy','false');$('sceneLoader').hidden=true;}
  function sceneFailed(hint,code){
    delete $('scene').dataset.loading;$('scene').setAttribute('aria-busy','false');$('sceneLoader').hidden=false;$('sceneLoader').dataset.state='error';$('sceneLoader').dataset.errorCode=code||'SCENE';$('sceneLoadTitle').textContent='小店暂时没能打开';$('sceneLoadHint').textContent=(hint||'可以重试加载，也可以先继续学习。')+'（'+(code||'SCENE')+'）';$('retryScene').hidden=false;
  }
  const icons=name=>`<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const escape=text=>String(text).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const sprite=id=>`<span class="decor-sprite decor-${id}" aria-hidden="true"></span>`;
  let skyState=K.sample(game.theme);
  const theme=()=>skyState.ui_theme;
  const rewardOwned=id=>game.side.some(side=>G.SIDE.find(t=>t.id===side).reward===id);
  function saveStatus(status,note=''){
    const messages={empty:'小岛设置 · 当前浏览器保存',restored:'小岛设置 · 已恢复',saved:'小岛设置 · 已保存',recovered:'已恢复备份 · 原始存档会保留',corrupt:'存档损坏 · 操作后先备份原文再保存',unsupported:'存档来自更新版本 · 当前进度不会保存',unavailable:'保存失败 · 刷新可能丢失进度',recovery_full:'原始存档已保护 · 请先处理恢复副本',invalid:'数据格式异常 · 未覆盖存档'};
    $('saveStatus').textContent=(messages[status]||messages.unavailable)+note;
    $('saveRetry').hidden=!['unavailable','invalid'].includes(status);
    document.querySelector('.save-footer').classList.toggle('warning',!['empty','restored','saved'].includes(status));
  }
  function save(){
    if(futureGame){saveStatus('unsupported');return false;}
    const chat=chatWasCloud?localChatHistory:game.npc_chat;
    tutorial.levels.L1.exercise_result.shop_game_v1={...game,npc_chat:chat};
    G.MAIN.forEach(task=>{
      const level=tutorial.levels[task.level];
      if(game.main.includes(task.id))level.task_checks[task.id]=true;
      const all=G.MAIN.filter(t=>t.level===task.level).every(t=>game.main.includes(t.id));
      if(all){level.completed=true;if(task.level==='L1')S.L1_TASK_IDS.forEach(id=>{level.task_checks[id]=true});}
    });
    tutorial.position={level_id:G.current(game)?.level||'L6',view:panel==='quests'?'level':'town'};
    const result=store.save(tutorial);
    if(result.status!=='saved'){saveStatus(result.status);return false;}
    tutorial=result.data;
    const kept=tutorial.levels.L1.exercise_result.shop_game_v1.npc_chat.length;
    saveStatus('saved',kept===chat.length?'':kept?'，仅保留最近对话':'，对话未保存');
    return true;
  }
  function setTheme(value){game.theme=value;renderTheme();save();}
  function renderTheme(){
    skyState=K.sample(game.theme);const night=skyState.ui_theme==='night',root=document.documentElement;
    root.dataset.theme=skyState.ui_theme;root.dataset.skyMode=game.theme;root.dataset.skyPhase=skyState.phase;
    for(const [key,value] of Object.entries(skyState.colors))root.style.setProperty('--sky-'+key,value);
    root.style.setProperty('--sky-stars',skyState.stars);root.style.setProperty('--sky-glow',skyState.glow);root.style.setProperty('--sky-daylight',skyState.daylight);
    for(const [name,body] of [['Sun',skyState.sun],['Moon',skyState.moon]]){const el=$('sky'+name);el.style.left=body.x+'%';el.style.top=body.y+'%';el.style.opacity=body.opacity;}
    root.style.setProperty('--sun-x',skyState.sun.x+'%');root.style.setProperty('--sun-fill',`rgb(255 ${Math.round(229-77*skyState.glow)} ${Math.round(162-63*skyState.glow)})`);
    for(const [id,value] of [['themeAuto','auto'],['themeDay','day'],['themeNight','night']])$(id).setAttribute('aria-pressed',String(game.theme===value));
    document.querySelector('meta[name="theme-color"]').content=skyState.colors.top;
    homeScene?.setAtmosphere(skyState.light);
  }
  // 钟点更新只改变天空与灯光，不写存档，也不重建三维场景。
  setInterval(()=>{if(!document.hidden&&game.theme==='auto')renderTheme();},1000);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)renderTheme();});
  function toast(text,upgrade=false){
    clearTimeout(toastTimer);$('toast').textContent=text;$('toast').className='toast show'+(upgrade?' upgrade':'');
    toastTimer=setTimeout(()=>{$('toast').className='toast'},upgrade?5000:3300);
  }
  function render(){
    renderPartnerName();renderSocialChat();renderTheme();const level=growthStage(),stage=journey?{...G.STAGES[level],xp:[0,320,640,800,960][level]}:G.STAGES[level],next=journey?(level<4?{xp:[320,640,800,960][level]}:null):G.STAGES[level+1],xp=journey?journey.progress().xp:G.xp(game),task=mainTask();
    $('shopOwner').textContent=game.shop_name;$('stageCount').textContent=(level+1)+' / 5';$('stageTitle').textContent=journey?window.EmcJourney.GROWTH[level]:stage.title;
    $('xpCount').textContent=next?xp+' / '+next.xp:xp+' · 满级';
    const progress=next?Math.min(100,(xp-stage.xp)/(next.xp-stage.xp)*100):100;
    $('xpFill').style.width=progress+'%';
    const progressbar=document.querySelector('.xp-track');progressbar.setAttribute('aria-valuenow',String(xp));progressbar.setAttribute('aria-valuemax',String(next?.xp||Math.max(xp,800)));
    $('sceneCaption').innerHTML=escape(stage.name)+' <span>·</span> Lv.'+(level+1);
    $('questChapter').textContent=journey?mainTask().id+' · '+mainTask().topic:task?'主线 · '+task.topic:'全部主线已完成';$('questTitle').textContent=task?.name||'让知识，成为你的经营能力';
    $('questHint').textContent='领任务 · 带锦囊 · 交成果 · 等确认';
    $('continueText').textContent='';$('continueHint').textContent=journey?.profile().category?task?.name||'准备真实首单':'先给小店定个方向';
    refreshInventoryDots();renderJournal();
    $('guideText').textContent='经营之路，先拿下这一步！';
    if(panel)renderPanel();
    homeReady=syncHome();
  }
  async function syncHome(){
    if(sceneSkipped)return;
    const stage=growthStage()+1,progress=journey?.progress(),modelLevel=progress?(progress.certified||['approved'].includes(progress.firstOrder)?5:progress.completed>=5?4:progress.completed>=4?3:progress.completed>=2?2:progress.completed>=1?1:0):[0,2,3,4,5][stage-1],sceneKey=stage+':'+modelLevel;
    if(homeScene&&homeStage===sceneKey){homeScene.draft=game;homeScene.sync();homeScene.setShopName(game.shop_name);homeScene.setAtmosphere(skyState.light);return homeScene.ready;}
    if(homeStage===sceneKey)return;
    if(homeScene?.presentable&&modelLevel>homeScene.modelLevel){
      const current=homeScene,previousKey=homeStage,token=++homeToken,dock=document.querySelector('.copilot-dock'),dockVisibility=dock.style.visibility;homeStage=sceneKey;finishConversation();cancelPaint();
      try{await current.upgradeTo(modelLevel,{onStart:()=>{closePanel();dock.classList.remove('mobile-chat-open');dock.style.visibility='hidden';$('npcAnchor').hidden=true;$('continueButton').focus({preventScroll:true});},onReveal:()=>{audio.play('upgrade');toast('小店升级！'+current.buildingEntry.name,true);juice.burst($('continueButton'));}});}
      catch(error){if(token===homeToken){homeStage=previousKey;recordSceneError(error,game.graphics_quality,'upgrade');toast('升级模型加载失败，当前小店已保留，请稍后重试。');}}
      finally{dock.style.visibility=dockVisibility;}
      return;
    }
    const token=++homeToken;selected=null;homeStage=sceneKey;homeScene?.dispose();homeScene=null;$('homeCanvas').hidden=false;
    sceneLoading('home');
    const deadline=setTimeout(()=>{if(token!==homeToken)return;++homeToken;homeScene?.dispose();homeScene=null;homeStage=0;$('homeCanvas').hidden=true;recordSceneError(new Error('场景加载超时'),'auto','deadline');sceneFailed('场景加载超时，请重试或先继续学习。','TIMEOUT');},155000);
    try{
      const {ShopScene}=await import(sceneURL.href);
      if(token!==homeToken)return;
      const modes=game.graphics_quality==='smooth'||preferLite?['smooth']:[game.graphics_quality,'smooth'];
      for(let attempt=0;attempt<modes.length;attempt++){
        const quality=modes[attempt];let candidate=null,attemptTimer=null;
        try{
          candidate=new ShopScene($('homeCanvas'),{stage,modelLevel,quality,framingElement:$('sceneFraming'),night:theme()==='night',atmosphere:skyState.light,shopName:game.shop_name,draft:game,onLoadProgress:p=>{if(token!==homeToken||(candidate&&homeScene!==candidate))return;const label=p.phase==='character'?partnerName():p.phase==='shop'?'店铺':'小岛';$('sceneLoadHint').textContent=p.phase==='manifest'?'正在读取场景清单…':p.phase==='compile'?'正在准备灯光与材质…':p.retrying?'网络中断，正在重试下载'+label+'…':p.decoding?'正在准备'+label+'贴图…':'正在下载'+label+'…'+(p.total?' '+Math.min(100,Math.round(p.loaded/p.total*100))+'%':p.loaded?' '+(p.loaded/1048576).toFixed(1)+' MB':'');},onContextLost:()=>{if(token!==homeToken)return;++homeToken;homeStage=0;homeScene?.dispose();homeScene=null;$('homeCanvas').hidden=true;recordSceneError(new Error('WebGL context lost'),quality,'render');sceneFailed('显卡连接中断，请点击重新加载。','GPU');},onNpcFrame:updateNpcFrame,isInventoryPoint:e=>panel==='inventory'&&inBackpack(e),onReturnDecoration:id=>{audio.play('cancel');game.placements=game.placements.filter(p=>p.id!==id);selected=null;homeScene.sync();save();renderInventory();},onSelect:id=>{if(id)audio.play('pick');selected=id;if(panel==='inventory')renderInventory();},onChange:()=>{audio.play('place');save();if(panel==='inventory')renderInventory();}});
          homeScene=candidate;
          await Promise.race([
            (async()=>{await candidate.ready;if(candidate.source!=='tripo_model')throw new Error('Scene assets unavailable');await candidate.prepareFrame();})(),
            new Promise((_,reject)=>{attemptTimer=setTimeout(()=>reject(new Error('场景资源或显卡准备超时')),attempt===0&&modes.length>1?45000:95000);})
          ]);
          if(token!==homeToken)return;
          $('homeCanvas').hidden=false;sceneLoaded();
          if(attempt>0)toast('已切换轻量 3D 场景，游戏可以继续。');
          return;
        }catch(error){
          if(token!==homeToken)return;
          const code=recordSceneError(error,quality,'initial');
          homeScene?.dispose();homeScene=null;
          if(attempt<modes.length-1){
            preferLite=true;
            $('sceneLoadHint').textContent='高清场景加载异常，正自动切换轻量模型…';
            continue;
          }
          homeStage=0;$('homeCanvas').hidden=true;
          sceneFailed(code==='TIMEOUT'?'资源加载超时，请重试或跳过 3D 进入任务。':code==='GPU'?'显卡渲染失败，请重试或跳过 3D 进入任务。':code==='NETWORK'?'部分模型下载失败，请重试或跳过 3D 进入任务。':'模型或贴图加载失败，请重试或跳过 3D 进入任务。',code);
        }finally{clearTimeout(attemptTimer);}
      }
    }catch(error){
      if(token!==homeToken)return;
      const code=recordSceneError(error,game.graphics_quality,'module');
      homeScene?.dispose();homeScene=null;homeStage=0;$('homeCanvas').hidden=true;
      sceneFailed('场景模块初始化失败，请重试或跳过 3D 进入任务。',code);
    }finally{clearTimeout(deadline);}
  }
  function openPanel(name,sound='open'){
    document.querySelector('.copilot-dock').classList.remove('mobile-chat-open');
    audio.play(sound);
    cancelPaint();finishConversation();
    const centered=name!=='journey'&&name!=='inventory',modal=name!=='inventory';
    if(name!=='journey')mail.cancel();$('missionBackdrop').hidden=!modal;$('missionBackdrop').classList.toggle('paper-visible',name==='journey');$('missionBackdrop').classList.toggle('panel-visible',centered);$('drawer').classList.toggle('centered-panel',centered);if(modal){$('drawer').setAttribute('role','dialog');$('drawer').setAttribute('aria-modal','true');$('drawer').setAttribute('aria-labelledby','panelTitle');}else{$('drawer').removeAttribute('role');$('drawer').removeAttribute('aria-modal');$('drawer').removeAttribute('aria-labelledby');}
    window.EmcRoute?.onView(name);
    panel=name;activeTask=null;answer=null;feedback=null;
    $('drawer').hidden=false;$('drawer').classList.toggle('backpack',name==='inventory');$('drawer').classList.toggle('journey-card',name==='journey');$('drawer').classList.toggle('companion-panel',name==='companion');renderPanel();$('closePanel').focus({preventScroll:true});
  }
  function closePanel(){mail.close();if(panel)audio.play('close');window.EmcRoute?.onView('island');cancelPaint();panel=null;$('drawer').removeAttribute('aria-modal');$('drawer').removeAttribute('role');$('drawer').hidden=true;activeTask=null;answer=null;feedback=null;}
  function renderPanel(){
    const titles={quests:['A LITTLE DETOUR','支线小挑战'],inventory:['LITTLE THINGS, BIG IDEAS','装饰背包'],collection:['GROW AT YOUR OWN PACE','成长图鉴'],journal:['MY SHOP JOURNAL','经营手帐'],settings:['MAKE IT YOURS','小店设置'],history:['CONVERSATIONS ON THE ISLAND','和'+partnerName()+'的对话'],missions:['YOUR JOURNEY','任务导航'],journey:['A LETTER FOR YOU',partnerName()+'的任务来信'],companion:['YOUR BUSINESS PARTNER','我的伙伴']};
    $('panelBody').classList.toggle('journey-body',panel==='journey');
    $('panelEyebrow').textContent=titles[panel][0];$('panelTitle').textContent=titles[panel][1];
    if(panel==='journal')renderJournalPanel();if(panel==='missions')renderMissionList();if(panel==='companion')renderCompanion();if(panel==='journey')journey?.render();if(panel==='quests')renderQuests();if(panel==='inventory')renderInventory();if(panel==='collection')renderCollection();if(panel==='settings')renderSettings();if(panel==='history')renderChatHistory();if($('panelBody').querySelector('.award-view'))$('panelTitle').textContent='通关证书';
  }
  function renderMissionList(){
    const p=journey.profile(),state=journey.progress(),labels={approved:'已完成',pending:'确认中',rejected:'待补充',ready:'进行中',draft:'草稿',locked:'未解锁'};
    $('panelBody').innerHTML=`<section class="mission-navigation"><header class="mission-overview"><div class="mission-overview-line"><span>${escape(window.EmcJourney.PLATFORMS[p.platform]?.name||'待选平台')} · ${escape(p.category||'待定类目')}</span><b>${state.completed}<small> / 6 关</small></b></div><div class="mission-progress" role="progressbar" aria-label="关卡完成进度" aria-valuemin="0" aria-valuemax="6" aria-valuenow="${state.completed}">${state.levels.map((l,i)=>`<i class="${i<state.completed?'complete':''}"></i>`).join('')}</div><p class="mission-list-intro">查看六关路线，点击已解锁的关卡阅读任务来信。</p></header><ol class="mission-list">${state.levels.map((l,i)=>`<li class="mission-step ${l.status}"><button data-mail-level="${l.id}" ${l.status==='locked'?'disabled':''} ${['ready','draft','rejected'].includes(l.status)?'aria-current="step"':''}><i>${l.status==='approved'?'✓':String(i+1).padStart(2,'0')}</i><span><b>${escape(l.title)}</b><small>${l.id} · ${l.topic}</small></span><em>${labels[l.status]}</em><svg class="icon" aria-hidden="true"><use href="#i-${l.status==='locked'?'time':'arrow'}"/></svg></button></li>`).join('')}</ol><footer class="mission-actions"><p class="mission-list-note">提交成果后继续下一关，审核通过计入结业。</p><div><button class="j-button primary" data-mail-current>拆开当前任务来信 →</button><button class="j-button" data-mail-side>可选支线</button></div>${!window.EmcSession?.isLoggedIn()?'<p class="mission-guest">游客可继续试玩，正式成果需登录保存。<button type="button" data-account-action="login">登录 / 注册 ↗</button></p>':''}</footer></section>`;
  }
  document.addEventListener('click',e=>{const level=e.target.closest('[data-mail-level]');if(level)openMission(null,level.dataset.mailLevel);else if(e.target.closest('[data-mail-current]'))openMission();else if(e.target.closest('[data-mail-side]')){tab='side';openPanel('quests');}});
  function renderQuests(){
    if(tab==='main'&&journey){startMain();return;}
    const body=$('panelBody');
    const tabs=`<div class="panel-tabs"><button class="${tab==='main'?'active':''}" data-tab="main">回到主线任务卡</button><button class="${tab==='side'?'active':''}" data-tab="side">可选支线 <small>${game.side.length}/6</small></button></div>`;
    if(activeTask){
      const t=activeTask,done=(t.level==='side'?game.side:game.main).includes(t.id);
      body.innerHTML=tabs+`<p class="eyebrow">${escape(t.topic)} · 教学挑战</p><h3 class="quest-heading">${escape(t.name)}</h3><p class="quest-question">${escape(t.question)}</p><div class="quest-options">${t.options.map((o,i)=>`<button class="quest-option ${answer===i?'selected':''}" data-answer="${i}" aria-pressed="${answer===i}" ${done?'disabled':''}><span class="choice-key">${String.fromCharCode(65+i)}</span><span>${escape(o)}</span></button>`).join('')}</div>${feedback?`<div class="quest-feedback ${feedback.ok?'success':''}" role="status">${escape(feedback.message)}</div>`:''}<div class="quest-reward"><span>${t.level==='side'?'✦ 完成装饰挑战':'✦ 经验 +'+t.xp}</span>${t.reward?`<span>解锁 ${escape(G.DECOR.find(d=>d.id===t.reward).name)}</span>`:''}</div><button class="small-button gold quest-submit" id="submitAnswer" ${!done&&answer===null?'disabled':''}>${done?(t.level==='side'?'返回支线列表':'继续下一步'):'确认我的判断'}</button><p class="muted-note">可以随时离开，已完成的进度会保留。<br>当前为教学练习，不会执行真实平台操作。</p>`;
    }else if(tab==='main'){
      body.innerHTML=tabs+(game.main.length===G.MAIN.length?`<div class="completed-banner">${icons('star')}<h3>从第一步，到独当一面。</h3><p>六个学习阶段已完成。<br>你的小店已成长为百货大楼，<br>也可以随时回顾每一项练习。</p></div>`:'')+G.MAIN.map((t,i)=>`<button class="quest-row" data-task="${t.id}"><span class="eyebrow">${String(i+1).padStart(2,'0')}</span><span class="row-text"><b>${escape(t.name)}</b><small>${t.level} · ${t.topic} · +80 经验</small></span><span>${game.main.includes(t.id)?'✓ 已完成':G.current(game)?.id===t.id?'进行中 →':'可预览'}</span></button>`).join('');
    }else{
      body.innerHTML=tabs+'<p class="muted-note">不赶进度，找点灵感。完成一项小练习，带一件装饰回家。</p>'+G.SIDE.map(t=>`<button class="quest-row" data-task="${t.id}"><span class="row-icon">${sprite(t.reward)}</span><span class="row-text"><b>${escape(t.name)}</b><small>${escape(G.DECOR.find(d=>d.id===t.reward).name)} · +20 经验</small></span><span>${game.side.includes(t.id)?'✓ 已获得':'探索 →'}</span></button>`).join('');
    }
  }
  const partNames={wall:'墙面',sign:'招牌',roof:'屋顶',decor:'装饰'};
  const colorNames={wall:['奶油白','鼠尾草','雾蓝','燕麦棕','浅丁香'],sign:['原木棕','松叶绿','海盐蓝','葡萄紫','蜂蜜金'],roof:['砖红','苔绿','雾蓝','暮紫','可可棕']};
  function refreshInventoryDots(){
    const unread=G.unreadInventory(game),keys=new Set(unread.map(item=>item.key)),categories=new Set(unread.map(item=>item.category));
    $('inventoryDot').hidden=unread.length===0;
    document.querySelector('[data-panel="inventory"]').setAttribute('aria-label',unread.length?'背包，有新物品':'背包');
    document.querySelectorAll('[data-bag-tab]').forEach(button=>button.setAttribute('aria-label',partNames[button.dataset.bagTab]+(categories.has(button.dataset.bagTab)?'，有新物品':'')));
    document.querySelectorAll('[data-new-category]').forEach(dot=>{dot.hidden=!categories.has(dot.dataset.newCategory);});
    document.querySelectorAll('[data-new-item]').forEach(dot=>{dot.hidden=!keys.has(dot.dataset.newItem);});
    document.querySelectorAll('[data-inventory-key]').forEach(button=>button.setAttribute('aria-label',button.dataset.inventoryLabel+(keys.has(button.dataset.inventoryKey)?'，新解锁':'')));
  }
  function viewInventoryItem(button){
    if(!button||!G.markInventorySeen(game,button.dataset.inventoryKey))return;
    refreshInventoryDots();save();
  }
  function renderInventory(){
    const dot=(kind,key)=>`<i class="bag-new-dot" data-new-${kind}="${escape(key)}" aria-hidden="true" hidden></i>`;
    const tabs=Object.entries(partNames).map(([id,name])=>`<button data-bag-tab="${id}" aria-pressed="${bagTab===id}">${name}${dot('category',id)}</button>`).join('');
    let content;
    if(bagTab!=='decor')content='<div class="paint-grid">'+G.PALETTES[bagTab].map((color,i)=>{
      const key=bagTab+':'+color,label=partNames[bagTab]+' · '+colorNames[bagTab][i];
      return `<button class="paint-item" data-inventory-key="${key}" data-inventory-label="${escape(label)}" data-paint-part="${bagTab}" data-color="${color}" aria-label="${escape(label)}" aria-pressed="${game[bagTab+'_color']===color}">${dot('item',key)}<span class="paint-sample sample-${bagTab}" style="--paint:${color}"></span><b>${colorNames[bagTab][i]}</b><small>${game[bagTab+'_color']===color?'使用中':'长按拖动'}</small></button>`;
    }).join('')+'</div>';
    else content='<div class="bag-decor-grid">'+G.DECOR.map(d=>{const owned=rewardOwned(d.id),placed=game.placements.some(p=>p.id===d.id);return `<button class="bag-decor ${owned?'':'locked'}" ${owned?`data-decor-id="${d.id}" data-inventory-key="decor:${d.id}" data-inventory-label="${escape(d.name)}"`:'data-side="true"'}>${owned?dot('item','decor:'+d.id):''}${sprite(d.id)}<b>${d.name}</b><small>${owned?(placed?'已摆放 · 可拖动':'长按拖到岛上'):'支线解锁'}</small></button>`}).join('')+'</div>';
    $('panelBody').innerHTML=`<div class="bag-tabs">${tabs}</div><p class="bag-hint" id="bagHint">${bagTab==='decor'?'长按物品拖到岛上；拖回背包取消':'长按配色，拖到'+(partNames[bagTab]||'小岛')+'；拖回背包取消'}</p>${content}<div class="bag-footer"><span>松手应用 · 自动保存</span><button id="undoPaint" ${paintUndo?'':'disabled'}>撤销上次修改</button></div>`;
    refreshInventoryDots();
  }
  function renderCollection(){
    const current=growthStage();
    $('panelBody').innerHTML='<p class="muted-note">五段成长，从小店到真实首单。<br>关卡成果确认后成长，首单核验通过才成为破零卖家。</p>'+G.STAGES.map((s,i)=>`<div class="stage-item ${i===current?'current':''}"><img src="assets/game/buildings-v2/level-${[0,2,3,4,5][i]}-reference.png" alt="${s.name}" loading="lazy"><div><b>Lv.${i+1} ${s.name}</b><p>${window.EmcJourney.GROWTH[i]}<br>${i===0?'L1 定方向 · L2 会选品':['','完成 L2','完成 L4','完成 L5 · L6 复盘','真实首单核验通过'][i]}</p></div><span class="stage-state">${i===current?'当前店铺':i<current?'已达成':'待成长'}</span></div>`).join('')+'<p class="muted-note">建筑等级代表教学成长，不是平台成交或正式认证。</p>';
  }
  function accountSettings(){
    const me=window.EmcSession?.current(),logged=me?.authenticated;
    return `<section class="account-settings" aria-label="玩家账号"><p class="field-label">玩家账号</p>${logged?`<b>${escape(me.player.display_name)}</b>${me.player.email?`<p class="account-email">${escape(me.player.email)}</p>`:''}<button type="button" class="small-button" data-account-action="logout">退出登录</button>`:`<p class="muted-note">登录 Acos Connect，使用统一玩家身份。教学和装修可以继续体验。</p><button type="button" class="small-button gold" data-account-action="login">登录 / 注册</button>`}<p class="muted-note">教学进度与装修仍保存在当前浏览器，登录不会将它们转为云存档或正式认证。</p></section>`;
  }
  function renderPartnerName(){
    const name=partnerName();$('npcInteract').querySelector('span').textContent=name;$('npcInteract').title=name;$('npcInteract').setAttribute('aria-label','和伙伴'+name+'对话');
    $('npcBubble').querySelector('header b').textContent=name;$('npcBubble').querySelector('header b').title=name;$('npcBubble').setAttribute('aria-label',name+'的消息');
    $('copilotProfile').setAttribute('aria-label','查看'+name+'的角色面板');$('copilotProfile').title=name+' · 我的伙伴';
    $('copilotInput').placeholder='问问'+name+'，下一步怎么做…';$('copilotInput').setAttribute('aria-label','给'+name+'发消息');updateChatAvailability();
  }
  function audioSettings(){
    const a=audio.state();
    return `<section class="setting-field audio-settings" aria-label="音乐与音效"><p class="field-label">音乐与音效</p><p class="muted-note">开张冲冲冲 · 128 BPM 原创街机循环</p>${[['music','背景音乐','musicVolume'],['sfx','互动音效','sfxVolume']].map(([key,label,volume])=>`<div class="audio-row"><span>${label}</span><button class="small-button" data-audio-toggle="${key}" aria-label="${label}" aria-pressed="${a[key]}" ${a.available?'':'disabled'}>${a[key]?'开启':'关闭'}</button></div><label class="audio-volume" for="${volume}"><span>音量 <output id="${volume}Value">${Math.round(a[volume]*100)}%</output></span><input id="${volume}" data-audio-volume="${volume}" aria-label="${label}音量" type="range" min="0" max="100" step="5" value="${Math.round(a[volume]*100)}" ${a.available?'':'disabled'}></label>`).join('')}<p class="muted-note">${a.available?'首次点击后播放，切到后台时暂停。':'当前浏览器暂不支持声音播放。'}</p></section>`;
  }
  function graphicsSettings(){return `<section class="setting-field quality-settings" aria-label="画面质量"><p class="quality-intro">选择适合设备的画面效果</p><div class="setting-actions quality-options">${[['auto','自动适配','按设备选择，推荐使用'],['smooth','流畅优先','轻量模型，减少卡顿'],['detail','精细画面','完整细节，适合高配设备']].map(([id,name,note])=>`<button class="small-button quality-option" data-graphics-quality="${id}" aria-pressed="${game.graphics_quality===id}"><b>${name}</b><small>${note}</small></button>`).join('')}</div><p class="muted-note quality-note">切换画质会重新加载小岛，已保存的设置和进度会保留。</p></section>`;}

  let settingsTab='shop';
  function settingGroup(icon,title,content,key){return `<section class="settings-group" id="settings-${key}" ${settingsTab===key?'':'hidden'}><h3><svg class="icon" aria-hidden="true"><use href="#i-${icon}"/></svg>${title}</h3><div class="settings-group-body">${content}</div></section>`;}
  function renderSettings(){
    const shop=`<div class="setting-field"><label for="shopNameInput">小店名字</label><div class="settings-name-row"><input id="shopNameInput" maxlength="12" value="${escape(game.shop_name)}" autocomplete="off"><button class="small-button gold" id="saveName">保存店名</button></div><p class="muted-note">最多 12 个字，会同步到店铺招牌。</p></div><div class="setting-field"><p class="field-label">日夜模式</p><div class="setting-actions">${[['auto','跟随时间'],['day','固定白天'],['night','固定夜晚']].map(([v,n])=>`<button class="small-button" data-theme-option="${v}" aria-pressed="${game.theme===v}">${n}</button>`).join('')}</div></div>`;
    const models=`<a class="settings-preview" href="tools/models.html" target="_blank" rel="noopener noreferrer"><img src="assets/game/buildings-v2/level-3-reference.png" alt="" width="80" height="80"><span><b>模型预览平台 ↗</b><small>查看六级店铺、浮岛与升级动画</small></span><svg class="icon" aria-hidden="true"><use href="#i-arrow"/></svg></a>`;
    const backup=accountSettings()+`<div class="setting-field settings-backup"><div><b>备份小店设置</b><p class="muted-note">导出当前浏览器的装修与偏好。</p></div><button class="small-button" id="exportSave">导出设置</button></div><p class="muted-note">装修设置保存在本浏览器；真实经营成果及确认进度登录后保存到云端。</p>`;
    const groups=[['shop','shop','我的小店',shop],['audio','chat','音乐与音效',audioSettings()],['graphics','sun','画面质量',graphicsSettings()],['models','paint','模型预览',models],['account','person','账号与存档',backup]];
    $('panelBody').innerHTML=`<div class="settings-layout settings-with-nav"><nav class="settings-nav" aria-label="设置分类">${groups.map(([key,icon,title])=>`<button type="button" data-settings-tab="${key}" aria-controls="settings-${key}" ${settingsTab===key?'aria-current="page"':''}><svg class="icon" aria-hidden="true"><use href="#i-${icon}"/></svg><span>${title}</span></button>`).join('')}</nav><div class="settings-content">${groups.map(([key,icon,title,content])=>settingGroup(icon,title,content,key)).join('')}</div></div>`;
    $('panelBody').querySelectorAll('[data-settings-tab]').forEach(button=>{button.onclick=()=>{
      settingsTab=button.dataset.settingsTab;
      $('panelBody').querySelectorAll('[data-settings-tab]').forEach(item=>{if(item===button)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');});
      $('panelBody').querySelectorAll('.settings-group').forEach(group=>{group.hidden=group.id!=='settings-'+settingsTab;});
      $('panelBody').querySelector('.settings-content').scrollTop=0;
    };});
  }

  function journalState(){
    const state=journey?.progress(),p=journey?.profile(),id=journey?.currentTask()?.id||state?.current?.id||'L1',story=window.EmcJourneyStory.get(id),records=journey?.practiceRecords()||[];
    const methods=(state?.levels||[]).filter(l=>l.status==='approved').flatMap(l=>window.EmcJourney.rewards(l.id,p?.platform));
    return {state,p,id,story,records,methods};
  }
  function renderJournal(){
    const host=$('shopJournal');if(!host||!journey)return;const j=journalState(),welcome=journey.summary().view==='welcome';
    host.innerHTML=`<header class="journal-heading"><b>经营手帐</b><small>FIELD NOTES</small></header><p class="journal-now"><b>${welcome?'从这里开始':'正在学 · '+(journey.currentTask()?.topic||'六关回顾')}</b>${escape(welcome?'认识你的小店，先跟着小商做一件小事。':j.story.learn)}</p><div class="journal-counts"><span><strong>${j.records.length}</strong>份成果</span><span><strong>${j.methods.length}</strong>个方法</span></div><button type="button" data-panel="journal" aria-label="打开经营手帐">翻开手帐 <span aria-hidden="true">↗</span></button>`;host.querySelector('button').onclick=()=>openPanel('journal');
  }
  function renderJournalPanel(){
    const j=journalState(),icon=id=>`<svg class="icon" aria-hidden="true"><use href="#i-${id}"/></svg>`;
    $('panelBody').innerHTML=`<article class="journal-paper journal-illustrated"><header class="journal-cover"><div><span class="eyebrow">MY FIELD NOTES</span><h3>小店成长手账</h3><p class="muted-note">收好每一次尝试，留下自己的经营方法。</p><div class="journal-totals"><span>${icon('quest')}<b>${j.records.length}</b>份成果</span><span>${icon('book')}<b>${j.methods.length}</b>个方法</span></div></div><img src="assets/game/characters/xiaoshang-portrait-v1.webp" alt="陪你记录成长的小商" width="160" height="160"></header><section class="journal-section journal-next"><div class="journal-section-title">${icon('send')}<h4>眼前这一小步</h4><span class="journal-level">${escape(j.id)}</span></div><p>${escape(j.story.firstAction)}</p><button class="small-button gold" data-mail-current>拆开当前来信 ↗</button></section><section class="journal-section"><div class="journal-section-title">${icon('quest')}<h4>留下的成果</h4><span>${j.records.length}</span></div>${j.records.length?j.records.map(r=>`<button type="button" class="journal-record" data-mail-level="${r.id}"><span class="journal-record-icon">${icon('check')}</span><span><b>${escape(r.title)}</b><small>${escape(r.status)} · 回看成果与审核记录</small></span><span>↗</span></button>`).join(''):`<div class="journal-empty">${icon('quest')}<div><b>第一份成果，等你写下</b><p>完成当前任务，就会收进这里。</p></div></div>`}</section><section class="journal-section"><div class="journal-section-title">${icon('book')}<h4>已经带走的方法</h4><span>${j.methods.length}</span></div>${j.methods.length?`<ul class="journal-methods">${j.methods.map(m=>`<li><a href="${escape(m.url||'assets/skills/'+m.id+'.zip')}" ${m.external?'target="_blank" rel="noopener noreferrer"':'download'}>${icon('book')}<span>${escape(m.name)}</span> ↗</a></li>`).join('')}</ul>`:`<div class="journal-empty">${icon('bag')}<div><b>你的经营工具包</b><p>任务审核通过后，方法会逐个解锁。</p></div></div>`}</section></article>`;
  }

  function openMission(entry,level){if(mail.state().opening)return;document.querySelector('.copilot-dock')?.classList.remove('mobile-chat-open');closePanel();mail.open(()=>{openPanel('journey','start');if(level)journey.openLevel(level,entry==='conversation'?'submit':entry);else journey.open(entry);if(entry==='conversation'&&!journey.collectConversation())toast('先和小商完成当前这一步，再整理成果。');$('drawer').setAttribute('role','dialog');$('drawer').setAttribute('aria-modal','true');const firstBtn=$('panelBody').querySelector('[data-j-action="begin"],.mail-attachment.primary,.j-button.primary');if(firstBtn)firstBtn.focus({preventScroll:true});});}
  function startMain(){openMission();}

  function showTask(id){
    const t=[...G.MAIN,...G.SIDE].find(t=>t.id===id);if(!t)return;
    activeTask=t;answer=null;feedback=null;
    if(t.level!=='side'&&!game.main.includes(id)&&G.current(game)?.id!==id)feedback={ok:false,message:'可以先了解题目；经验会在完成前面的主线后发放。'};
    renderQuests();
  }
  function submit(){
    if(!activeTask)return;
    const done=(activeTask.level==='side'?game.side:game.main).includes(activeTask.id);
    if(done){activeTask=activeTask.level==='side'?null:G.current(game);answer=null;feedback=null;renderQuests();return;}
    const before=growthStage(),result=G.complete(game,activeTask.id,answer);
    feedback={ok:result.ok,message:result.ok?result.why:result.reason};
    if(result.ok){
      const saved=save();render();
      if(!saved){toast($('saveRetry').hidden?'挑战进度未保存，请查看存档提示':'挑战进度保存失败，暂存于本页，请重试保存');return;}
      const after=growthStage();audio.play(after>before?'upgrade':'reward');juice.burst($('sideButton'));toast(after>before?'小店升级！现在是 Lv.'+(after+1)+' '+G.STAGES[after].name:'支线挑战完成'+(result.reward?' · '+G.DECOR.find(d=>d.id===result.reward).name+' 已放入背包':''),after>before);
    }else{audio.play('wrong');renderQuests();}
  }
  function npcAvailable(){return !!npcState?.visible&&homeScene?.presentable&&!homeScene?.upgradeEffect&&!$('scene').dataset.loading;}
  function updateChatAvailability(){
    const available=npcAvailable(),ready=!sending&&!paintDrag?.active;
    $('copilotInput').disabled=!ready;$('copilotSend').disabled=!ready||(!window.EmcChatMedia?.images().length&&!$('copilotInput').value.trim());
    const text=sending?partnerName()+'正在回应…':!available?partnerName()+' · 文本聊天可用':partnerName()+' · '+chatSourceLabel();
    if($('copilotStatus').textContent!==text)$('copilotStatus').textContent=text;
    document.querySelector('.copilot-dock').classList.toggle('npc-unavailable',!available);
    renderChatSuggestions();
    if(panel==='companion'){
      const presence=$('panelBody').querySelector('.companion-presence');if(presence){const label=available?'就在岛上，随时聊聊':'文字对话随时可用';if(presence.textContent!==label)presence.textContent=label;presence.classList.toggle('away',!available);}
      $('panelBody').querySelectorAll('[data-companion-talk]').forEach(button=>{if(button.disabled!==!ready)button.disabled=!ready;});
    }
  }
  function fitNpcCloud(){
    const bubble=$('npcBubble');if(bubble.hidden)return;
    $('npcScrollHint').hidden=$('npcSpeech').scrollHeight<=$('npcSpeech').clientHeight+1;
    const width=bubble.offsetWidth,height=bubble.offsetHeight,key=width+':'+height;
    if(bubble.dataset.cloudSize===key)return;bubble.dataset.cloudSize=key;
    // 顶部与底部使用固定弧度，只延长云朵中段，长回复不会把云边拉入文字区。
    const h=Math.max(180,height*300/width),svg=bubble.querySelector('.npc-cloud');
    svg.setAttribute('viewBox',`0 0 300 ${h}`);
    svg.querySelector('path').setAttribute('d',`M42 ${h-26}C17 ${h-25} 5 ${h-41} 10 ${h-57}C-1 ${h-74} 5 87 21 80C9 56 26 36 48 39C55 16 80 10 99 23C117 3 147 6 162 21C183 7 211 16 216 36C249 23 278 35 280 57C295 60 305 83 289 102C305 ${h-52} 286 ${h-29} 261 ${h-30}C251 ${h-9} 224 ${h-2} 205 ${h-14}C185 ${h+5} 155 ${h-2} 145 ${h-12}C128 ${h+2} 102 ${h-3} 92 ${h-16}C71 ${h-1} 46 ${h-5} 42 ${h-26}Z`);
  }
  function updateNpcFrame(state){
    npcState=state;
    const available=npcAvailable(),anchor=$('npcAnchor');anchor.hidden=!available;
    if(available){anchor.style.left=state.screen.x+'px';anchor.style.top=state.screen.y+'px';const width=$('npcBubble').offsetWidth||(innerWidth<=370?200:innerWidth<=700?230:270);const offset=Math.max(width/2+12,Math.min(innerWidth-width/2-12,state.screen.x))-state.screen.x;$('npcBubble').style.left=offset+'px';$('npcBubble').style.setProperty('--tail-x',Math.max(12,Math.min(width-22,width/2-offset-5))+'px');if(innerWidth<=700){const bubble=$('npcBubble'),speech=$('npcSpeech'),chrome=bubble.hidden?108:bubble.offsetHeight-speech.clientHeight,ceiling=Math.max(...['.player-card','.shortcuts','.shop-journal'].map(selector=>document.querySelector(selector).getBoundingClientRect().bottom))+8;const limit=Math.max(20,Math.min(80,Math.floor((state.screen.y-28-ceiling-chrome)/20)*20));bubble.style.setProperty('--npc-text-max',limit+'px');}else $('npcBubble').style.removeProperty('--npc-text-max');}
    else if(conversation||!$('npcBubble').hidden){finishConversation();}
    fitNpcCloud();
    const bubble=$('npcBubble');
    if(available&&innerWidth<=700&&!bubble.hidden){
      // A short viewport can leave less room above the guide than the cloud's
      // header and buttons need. Keep the whole cloud below the upper controls.
      const ceiling=Math.max(...['.topbar','.player-card','.shortcuts','.quest-peek'].map(selector=>document.querySelector(selector).getBoundingClientRect().bottom))+8;
      bubble.style.bottom=Math.min(32,state.screen.y-ceiling-bubble.offsetHeight)+'px';
    }else bubble.style.removeProperty('bottom');
    updateChatAvailability();
  }
  function finishConversation(){
    speechEpoch++;conversation=false;homeScene?.guide?.setTalking(false);homeScene?.guide?.stopSpeaking();$('npcBubble').hidden=true;bubbleUntil=0;bubbleKind=null;
  }
  function startConversation(){
    if(!npcAvailable()||!homeScene?.guide?.setTalking(true))return false;
    conversation=true;return true;
  }
  function speak(text,kind='reply',source){
    if(!npcAvailable())return;
    audio.play('message');homeScene?.guide?.speak(text);
    if(innerWidth>700||document.querySelector('.copilot-dock').classList.contains('mobile-chat-open')){$('npcBubble').hidden=true;bubbleUntil=0;bubbleKind=null;return;}
    bubbleKind=kind;bubbleUntil=performance.now()+(kind==='reminder'?6500:Math.max(12000,Math.min(24000,text.length*150)));
    $('npcSpeech').innerHTML=window.EmcMarkdown.render(text);$('npcSpeech').scrollTop=0;$('npcReplySource').textContent=source||chatSourceLabel();$('npcBubble').hidden=false;
    $('npcContinue').hidden=kind==='reminder';$('npcTask').hidden=kind!=='reminder';$('npcMissionActions').hidden=true;
    // Measure and position the visible cloud before paint, even if the next 3D
    // frame is delayed. Hidden clouds have no measurable width or height.
    updateNpcFrame(npcState);
  }
  let visibleCompanionScope='',visibleCompanionLevel='',chatRevision=0;
  const agentScopes=new Set();
  function serverAgentProject(){return (window.EmcSession?.isLoggedIn()?journey?.summary().project_id:null)||(window.EmcAgentClient?.guestAvailable()?'guest':null);}
  window.EmcAgentClient?.configure({contextProvider:()=>journey?.context()||{}});
  window.addEventListener('emc-agent-ready',()=>{renderSocialChat();if(panel==='companion')renderCompanion();});
  function syncServerCompanion(){
    const id=serverAgentProject(),scope=companionScope();if(!id||!window.EmcAgentClient||agentScopes.has(scope))return;
    agentScopes.add(scope);
    const revision=chatRevision;
    const isCurrent=()=>revision===chatRevision&&scope===companionScope();
    Promise.all([window.EmcAgentClient.activity(id),window.EmcAgentClient.history(id)]).then(([,history])=>{
      if(!isCurrent()||sending||history.stale)return;
      game.npc_chat=history.items.flatMap(turn=>[{role:'user',text:turn.message,source:'local-guide'},{role:'assistant',text:turn.reply.text,source:turn.reply.source}]);
      renderSocialChat();if(panel==='companion')renderCompanion();if(panel==='history')renderChatHistory();
    }).catch(()=>{if(isCurrent())toast('伙伴云端存档暂未接通，发送消息时会重试。');});
  }
  async function refreshEmotion(){
    const id=serverAgentProject(),scope=companionScope();if(!id||document.hidden||sending||!window.EmcAgentClient)return;
    try{await window.EmcAgentClient.activity(id);if(scope!==companionScope()||sending)return;renderSocialChat();if(panel==='companion')renderCompanion();}catch(_){}
  }
  setInterval(refreshEmotion,30000);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)window.EmcAgentClient?.pause(serverAgentProject());else refreshEmotion();});
  function currentCompanionTask(){const task=journey?.currentTask?.()||journey?.progress().current;return task?{...task,name:task.title,required_evidence:task.slots.filter(s=>s.required).map(s=>s.label)}:null;}
  function readCompanion(){
    const scope=companionScope();
    if(scope!==visibleCompanionScope){
      chatRevision++;
      if(chatWasCloud)game.npc_chat=localChatHistory;
      if(serverAgentProject()){
        if(!chatWasCloud)localChatHistory=game.npc_chat;
        game.npc_chat=[];chatWasCloud=true;
      }else chatWasCloud=false;
      agentScopes.delete(scope);visibleCompanionScope=scope;
      companionFeedback=null;companionQuote='';perkExpanded=false;
    }
    const level=currentCompanionTask()?.id||'first_order';if(level!==visibleCompanionLevel){visibleCompanionLevel=level;companionFeedback=null;companionQuote='';perkExpanded=false;}
    if(serverAgentProject()){syncServerCompanion();const practice=M.enter(companionStore.read(),level),live=window.EmcAgentClient?.snapshot(serverAgentProject());return {...practice,affinity:live?.affinity??practice.affinity,patience:live?.patience??practice.patience,source:live?'server':'local-practice'};}
    const agent=window.EmcAgentClient?.snapshot(journey?.summary().project_id);if(agent)return {...M.enter(companionStore.read(),level),...agent};const previous=companionStore.read(),next=M.enter(previous,level);if(previous.level!==next.level)companionSaveOk=window.EmcSession?.isLoggedIn()?true:companionStore.save(next);return next;
  }
  function openCompanion(introduce=false){
    openPanel('companion');
    if(introduce&&npcAvailable()&&startConversation()){
      const task=currentCompanionTask(),text=companionBrief(task,task?.status,partnerName());companionQuote=text;speak(text,'mission','本地任务引导');
      if(game.npc_chat.at(-1)?.text!==text)appendChat('assistant',text,'local-guide');renderCompanion();
    }
  }
  function askCompanion(text,send=false){
    const prompt=String(text).slice(0,2000);guidedPrompts.add(prompt);if(guidedPrompts.size>30)guidedPrompts.delete(guidedPrompts.values().next().value);
    $('copilotInput').value=prompt;updateChatAvailability();
    $('copilotInput').focus({preventScroll:true});if(send)$('copilotForm').requestSubmit();
  }
  function renderCompanion(){
    const body=$('panelBody'),scroll=body.scrollTop,state=readCompanion(),task=currentCompanionTask(),name=escape(partnerName()),available=npcAvailable(),owned=state.perks.includes(task?.id),last=companionFeedback;
    const status={ready:'一起开始',draft:'整理成果',pending:'成果确认中',rejected:'补齐材料'}[task?.status]||'准备最终试炼';
    const btn=(action,text,primary=false,talk=false)=>`<button type="button" class="small-button ${primary?'gold':''}" data-companion-action="${action}" ${talk?'data-companion-talk':''} ${talk&&sending?'disabled':''}>${text}</button>`;
    const meter=(id,label,value,description)=>`<div class="companion-meter ${id}"><label>${label}<b>${value}<small>/100</small></b></label><div class="companion-track" role="progressbar" aria-label="${label}" aria-valuenow="${value}" aria-valuemin="0" aria-valuemax="100"><i style="width:${value}%"></i></div><p>${description}</p></div>`;
    body.innerHTML=`<section class="companion-hero"><img class="companion-portrait" src="assets/game/characters/xiaoshang-portrait-v1.webp" alt="经营伙伴${name}的形象"><div class="companion-identity"><small>一起把生意做起来</small><h3>${name}</h3><p>${M.relationship(state)}${state.emotion?' · '+escape(state.emotion.mood):''}</p><span class="companion-presence ${available?'':'away'}">${available?'就在岛上，随时聊聊':'文字对话随时可用'}</span></div></section><div class="companion-meters">${meter('affinity','好感度',state.affinity,'每一次认真交流，都会更了解彼此。')}${meter('patience','耐心值',state.patience,state.emotion?escape(state.emotion.paused?'成果审核中，停滞计时暂停。':state.emotion.example):state.patience<45?'先聚焦一件小事，基础问题也可以问。':'给出目标和依据，我陪你想得更深。')}</div><blockquote class="companion-quote">${escape(companionQuote||companionBrief(task,task?.status,partnerName()))}</blockquote>${last?`<div class="companion-turn-note" role="status"><b>${last.assessment.high_quality?'这一问，有目标也有依据。':'我们先把问题说具体。'}</b><br>好感度 ${last.state.last.affinity_delta>=0?'+':''}${last.state.last.affinity_delta} · 耐心值 ${last.state.last.patience_delta>=0?'+':''}${last.state.last.patience_delta}<div class="companion-dimensions">${last.assessment.dimensions.map(d=>`<span class="${d.met?'met':''}">${d.met?'✓':'＋'} ${d.label}</span>`).join('')}</div></div>`:''}<section class="companion-section"><span class="companion-current">${task?escape(task.id+' · '+task.topic):'最终试炼'} / ${status}</span><h4 class="companion-mission-title">${escape(task?.name||'卖出真实首单')}</h4><p>${task?'这一步要交回：'+escape(task.deliverable):'六环节已完成。首单核验开放后，用真实订单完成最后的试炼。'}</p><div class="companion-actions">${btn('talk','回到当前步骤 →',true,true)}</div><details class="j-secondary"><summary>查看任务要求</summary>${btn('card','回看任务卡')}</details></section><details class="j-secondary"><summary>查看伙伴成长与交流建议</summary><section class="companion-section"><h4>把问题交给我，一起往前走</h4><p>先说目标，再补充你知道的事实、范围和已经试过的办法。不必一次说全，我会接着问。</p><div class="companion-prompts">${btn('clarify','我拿不定主意，先问我最关键的信息。',false,true)}${btn('reason','帮我分清：哪些有依据，哪些还要验证？',false,true)}</div></section><section class="companion-section"><h4>藏着一份本关验证锦囊</h4><div class="companion-streak"><div><strong>${owned?'3':state.streak}/3</strong><br><small>${owned?'本关福利已解锁':'连续三次有目标、有依据的提问'}</small></div><div class="companion-seals" aria-hidden="true">${[1,2,3].map(n=>`<i class="${n<=(owned?3:state.streak)?'active':''}">✦</i>`).join('')}</div></div><p>在清楚的目标外，补足事实、范围、已尝试的动作中的两项。换个环节，伙伴重新就位。</p><div class="companion-perk"><b>${owned?'已解锁 · 本关验证锦囊':'未解锁 · 把判断变成可验证的下一步'}</b>${owned?`<div class="companion-actions">${btn('perk',perkExpanded?'收起锦囊':'打开专属锦囊')}</div>${perkExpanded?M.perk(task).map(item=>`<article><b>${escape(item.title)}</b><p>${escape(item.text)}</p></article>`).join(''):''}`:'<p>解锁后，会多一份拆假设、做对照、整理证据的检查清单。</p>'}</div></section></details><p class="companion-local-note">${state.source==='server'?'对话及好感度云端记录':'伙伴成长试运行'} · ${state.source==='server'?'好感和耐心由小商 Agent 更新；登录后按账号保存':companionSaveOk?'当前浏览器、当前账号与项目分别保存':'本地保存暂不可用，刷新可能丢失进度'}。${state.source==='server'?'数值随交流更新，不影响答疑或审核。':'提问质量按本地练习规则识别，答疑通过现有小商 Agent 进行。'}不会发放正式经验或替代成果核验。${state.source==='server'?'亲密度由服务端按账号维护。':'快捷提问和重复问题不重复计分。'}${state.emotion?'耐心低时会逐步催促、冷淡或刻薄吐槽，但仍会帮你完成任务。':'耐心值较低时会先拆小问题，不会关闭基础答疑或主线任务。'}</p>`;
    body.scrollTop=scroll;
  }
  document.addEventListener('click',e=>{
    const action=e.target.closest('[data-companion-action]')?.dataset.companionAction;if(!action)return;
    if(['talk','clarify','reason','perk'].includes(action))audio.play('click');
    if(action==='plan'){openMission('conversation',currentCompanionTask()?.id||'L1');}
    else if(action==='report'){const prompt=journey?.reportPrompt();if(prompt){pendingReport={level:currentCompanionTask()?.id,prompt};window.EmcOpenCompanionChat(prompt,{send:true});}}
    else if(action==='card')openMission(null,currentCompanionTask()?.id);
    else if(action==='kit')openMission('kit',currentCompanionTask()?.id);
    else if(action==='deliver')openMission('submit',currentCompanionTask()?.id);
    else if(action==='perk'){perkExpanded=!perkExpanded;if(panel==='missions')renderMissionList();if(panel==='companion')renderCompanion();}
    else if(['talk','clarify','reason'].includes(action)){
      const task=currentCompanionTask();
      window.EmcOpenCompanionChat(action==='talk'?globalThis.EmcLevelCoach.prompt(task,journey.profile()):action==='clarify'?'我在做「'+(task?.name||'当前任务')+'」，还拿不定主意，请先问我最关键的信息。':'我在做「'+(task?.name||'当前任务')+'」，请帮我分清已有事实、假设和下一步验证办法。',{send:true});
    }
  });
  function chatSourceLabel(){const source=game.npc_chat.filter(row=>row.role==='assistant').at(-1)?.source;return source?C.sourceLabel(source):serverAgentProject()?'小商':'关卡引导';}
  function renderChatHistory(){
    const messages=game.npc_chat;
    $('panelBody').innerHTML='<p class="muted-note">'+(serverAgentProject()?(serverAgentProject()==='guest'?'对话按当前浏览器游客会话保存在服务端。':'对话按当前账号与项目保存在服务端。'):'对话保存在当前浏览器。')+'按记录标注回复来源。</p><div class="chat-log">'+(messages.length?messages.map(m=>`<article class="chat-message ${m.role}"><header><b>${m.role==='user'?'你':escape(partnerName())}</b><small>${m.role==='assistant'?C.sourceLabel(m.source):'玩家'}${m.time?' · '+new Date(m.time).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}):''}</small></header><div class="message-content ${m.role==='assistant'?'markdown-body':'plain-text'}">${m.role==='assistant'?window.EmcMarkdown.render(m.text):escape(m.text)}</div></article>`).join(''):'<div class="chat-empty">还没有聊过天。<br>在底部向'+escape(partnerName())+'打个招呼吧。</div>')+'</div>';
    $('panelBody').scrollTop=$('panelBody').scrollHeight;
  }
  function companionBrief(task,status,name){const state=serverAgentProject()?window.EmcAgentClient?.snapshot(serverAgentProject()):null;const prefix=state?.emotion&&state.patience<55&&!state.emotion.paused?state.emotion.example+' ':'';return prefix+(journey?.summary().view==='welcome'?'我是'+name+'，会陪你从零学习电商。先拆开我的第一封信，认识一下这间小店；不用急着准备成果。':M.brief(task,status,name));}
  const chatTurnMeta=new Map();let chatMetaEpoch=0;
  function renderChatSuggestions(){
    const host=$('copilotSuggestions');if(!host)return;
    const task=currentCompanionTask(),turns=game.npc_chat.filter(row=>row.role==='user').length,hasConversation=turns>0;
    const welcome=journey?.summary().view==='welcome'&&!hasConversation&&(!task||task.id==='L1')&&!journey?.progress().submittedCount,scope=companionScope();
    const key=scope+':'+(welcome?'welcome':task?.id||'review')+':'+(task?.status||'');
    if(host.dataset.scope!==key){
      host.dataset.scope=key;
      const topic=task?.topic||'六关回顾';
      const prompts=welcome?[
        ['先认识一下小店','我是新手，请先介绍这间小店，告诉我现在只需要做哪一件事。'],
        ['还没方向，也能开始吗？','我还没想好做什么生意，请从一个最关键的问题开始问我。']
      ]:task?.status==='pending'?[
        ['帮我看看确认进度','我正在做 '+task.id+'「'+task.name+'」，请查看本关成果的实际确认进度，告诉我现在要做什么。'],
        ['等待时先做什么？','我正在做 '+task.id+'「'+task.name+'」，本关成果已经提交。等待确认期间，请只推荐一个可以继续的小步骤。']
      ]:task?.status==='rejected'?[
        ['先补哪一处？','我正在做 '+task.id+'「'+task.name+'」，请根据本关实际审核反馈，先带我补最关键的一处。'],
        ['帮我梳理已有材料','我正在做 '+task.id+'「'+task.name+'」，请帮我检查本关已有的成果和材料，先指出一个最需要补充的信息，不要编造缺失内容。']
      ]:[
        [topic+'，先做哪一步？','我正在做 '+(task?.id||'L6')+'「'+(task?.name||'六关回顾')+'」，请利用我已经提供的信息，带我做眼前的一小步，一次只问一个关键问题。'],
        ['我还没想好，先问我一个问题','我正在做 '+(task?.id||'L6')+'「'+(task?.name||'六关回顾')+'」，还拿不定主意，请先问我一个最关键的问题。']
      ];
      const imageButton=$('chatPickImage');imageButton?.remove();
      host.innerHTML=`<small>${welcome?'从这里开始':'接着聊 · '+escape(task?.id||'')+' '+escape(topic)}</small>`+prompts.map(([label,prompt])=>`<button type="button" data-chat-suggestion="${escape(prompt)}" title="填入消息，修改后再发送">${escape(label)}</button>`).join('');
      if(imageButton){const actions=document.createElement('span');actions.className='chat-question-actions';actions.append(host.lastElementChild,imageButton);host.append(actions);}
    }
    const disabled=sending||Boolean(paintDrag?.active);host.querySelectorAll('[data-chat-suggestion]').forEach(button=>{if(button.disabled!==disabled)button.disabled=disabled;});
    const finish=$('copilotFinish');if(finish){finish.hidden=turns<3||['pending','approved','locked'].includes(task?.status);finish.disabled=disabled;}
  }
  $('copilotSuggestions').addEventListener('click',event=>{
    const button=event.target.closest('[data-chat-suggestion]');if(!button||button.disabled)return;
    audio.play('click');askCompanion(button.dataset.chatSuggestion);
  });
  function renderSocialChat(){
    const host=$('socialMessages');if(!host)return;const state=readCompanion(),name=partnerName();
    renderChatSuggestions();
    $('socialName').textContent=name;$('socialAffinity').textContent=state.affinity+'/100';$('socialPatience').textContent=state.patience+'/100';$('companionAvatar').setAttribute('aria-label','查看'+name+'的详情');
    const rows=C.history([...game.npc_chat,...[...eventMessages.values()].filter(e=>e.scope===companionScope())].sort((a,b)=>(Number(a.time)||0)-(Number(b.time)||0)),8000).slice(-30),nearBottom=host.scrollHeight-host.scrollTop-host.clientHeight<60;
    let markup=rows.length?rows.map((row,idx)=>`<article class="social-message ${row.role==='user'?'mine':'theirs'}" data-chat-idx="${idx}"><small>${row.role==='user'?'我':escape(name)}</small><div class="message-content ${row.role==='assistant'?'markdown-body':'plain-text'}">${row.role==='assistant'?window.EmcMarkdown.render(row.text):escape(row.text).replaceAll('\n','<br>')}</div></article>`).join(''):`<article class="social-message theirs"><small>${escape(name)}</small><p>${escape(companionBrief(currentCompanionTask(),currentCompanionTask()?.status,name))}</p></article>`;

    const renderKey=markup+'::'+chatMetaEpoch;
    if(host.dataset.renderKey!==renderKey){
      host.dataset.renderKey=renderKey;host.innerHTML=markup;
      rows.forEach((row,idx)=>{if(row.role!=='user'){const meta=chatTurnMeta.get(String(row.text||'').trim()),card=meta&&window.EmcAvatarAgent?.buildAgentCardElement?.(meta);if(card)host.querySelector(`[data-chat-idx="${idx}"]`)?.appendChild(card);}});
      rows.forEach((row,idx)=>{if(row.role==='user'){const images=window.EmcChatMedia?.sent(row.text)||[];const target=host.querySelector(`[data-chat-idx="${idx}"]`);for(const url of images){const image=new Image();image.src=url;image.alt='已发送图片';image.className='chat-sent-image';target?.append(image);}}});
      if(nearBottom)host.scrollTop=host.scrollHeight;
    }
  }
  function appendChat(role,text,source,meta){
    chatRevision++;
    if(meta&&typeof text==='string'){chatTurnMeta.set(text.trim(),meta);chatMetaEpoch++;}
    game.npc_chat=C.history([...game.npc_chat,{role,text,source,time:Date.now()}],8000);
    if(!chatWasCloud&&!window.EmcSession?.isLoggedIn())save();
    renderSocialChat();if(panel==='history')renderChatHistory();
  }
  window.EmcOpenCompanionChat=(message,{send=false}={})=>{
    const dock=document.querySelector('.copilot-dock');
    window.EmcChatMedia?.show();
    if(panel) closePanel();
    if(innerWidth<=700) dock.classList.add('mobile-chat-open');
    renderSocialChat();
    if(typeof message==='string'&&message.trim())$('copilotInput').value=message.slice(0,2000);
    updateChatAvailability();
    $('copilotInput').focus({preventScroll:true});
    if(send&&$('copilotInput').value.trim()&&!$('copilotInput').disabled)$('copilotForm').requestSubmit();
    return true;
  };
  $('copilotInput').addEventListener('input',updateChatAvailability);
  $('copilotInput').addEventListener('focus',()=>{if(panel&& !document.querySelector('.copilot-dock').classList.contains('mobile-chat-open'))closePanel();if(npcAvailable())startConversation();});
  $('copilotInput').addEventListener('blur',()=>{if(!sending&&$('npcBubble').hidden)finishConversation();});
  $('npcInteract').onclick=()=>{if(npcAvailable())openCompanion(true);};
  const placeSocialChat=()=>{const nav=document.querySelector('.quest-peek').getBoundingClientRect(),dock=document.querySelector('.copilot-dock');dock.style.setProperty('--social-top',(nav.bottom+16)+'px');dock.style.setProperty('--social-right',(innerWidth-nav.right)+'px');dock.style.setProperty('--social-width',Math.min(480,Math.max(360,innerWidth*.34))+'px');};
  new ResizeObserver(placeSocialChat).observe(document.querySelector('.quest-peek'));window.addEventListener('resize',placeSocialChat);placeSocialChat();
  $('companionAvatar').onclick=()=>openCompanion();
  $('copilotProfile').onclick=()=>{if(panel==='companion')closePanel();else openCompanion();};
  $('closeNpcBubble').onclick=$('npcContinue').onclick=()=>{finishConversation();$('copilotInput').blur();lastReminderAt=performance.now();};
  $('npcBubble').addEventListener('pointerenter',()=>{if(bubbleKind==='reminder'&&npcAvailable())homeScene.guide.setTalking(true);});
  $('npcBubble').addEventListener('pointerleave',()=>{if(!conversation&&!sending)homeScene?.guide?.setTalking(false);});
  $('npcTask').onclick=()=>{finishConversation();startMain();};
  $('expandCompanionChat').onclick=e=>{const expanded=document.querySelector('.copilot-dock').classList.toggle('chat-expanded');$('expandCompanionChat').textContent=expanded?'收起':'展开';$('expandCompanionChat').setAttribute('aria-expanded',String(expanded));$('expandCompanionChat').setAttribute('aria-label',expanded?'收起对话阅读':'展开对话阅读');if(e.detail>0)$('expandCompanionChat').blur();};
  $('closeMobileChat').onclick=()=>window.EmcChatMedia?.hide();
  $('copilotHistory').setAttribute('aria-label','打开伙伴对话');
  $('copilotHistory').onclick=()=>{if(document.querySelector('.copilot-dock').classList.contains('chat-collapsed')){window.EmcChatMedia?.show();renderSocialChat();return;}if(innerWidth<=700){const dock=document.querySelector('.copilot-dock'),opening=!dock.classList.contains('mobile-chat-open');closePanel();dock.classList.toggle('mobile-chat-open',opening);$('copilotHistory').setAttribute('aria-expanded',String(opening));renderSocialChat();if(opening)$('socialMessages').scrollTop=$('socialMessages').scrollHeight;}else if(panel==='history')closePanel();else openPanel('history');};
  $('copilotForm').addEventListener('submit',async e=>{
    e.preventDefault();const images=window.EmcChatMedia?.images()||[];const message=$('copilotInput').value.trim().slice(0,2000)||(images.length?'请看看这些图片，给我具体建议。':'');
    if(sending||!message||paintDrag?.active)return;
    if(pendingReport&&pendingReport.level!==currentCompanionTask()?.id)pendingReport=null;
    if(/(?:整理|汇总|生成).{0,12}(?:成果|报告|规划)/.test(message)&&!pendingReport)pendingReport={level:currentCompanionTask()?.id,prompt:message};
    npcState=homeScene?.guide?.status(true)||null;
    if(npcAvailable())startConversation();
    if(panel!=='companion')closePanel();sending=true;
    void window.EmcAvatarAgent?.autoConnect?.();window.dispatchEvent(new CustomEvent('emc:companion-thinking'));const scene=homeScene,epoch=speechEpoch,scope=companionScope();window.EmcChatMedia?.busy(true);const displayMessage=message+(images.length?'\n[已发送 '+images.length+' 张图片]':'');window.EmcChatMedia?.remember(displayMessage,images);appendChat('user',displayMessage,'local-guide');$('copilotInput').value='';updateChatAvailability();speak('让我看看你现在的进度…','waiting');
    const controller=replyController=new AbortController();let timer;
    try{
      const assessment=M.assess(message),practice=readCompanion(),guided=guidedPrompts.has(message);
      const context={...(journey?.context()||{}),images,project_id:serverAgentProject(),page_context:{page:panel||'shop',selected_item:typeof selected==='string'?selected:null},companion:{affinity:practice.affinity,patience:practice.patience,advice_depth:M.depth(practice,assessment),question_dimensions:assessment.dimensions,source:'local-practice'},companion_name:partnerName(),stage:growthStage()+1,xp:journey?journey.progress().xp:G.xp(game),task:journey?.context().task||mainTask(),history:C.history(game.npc_chat,2000).slice(-12)};
      if(!serverAgentProject()&&typeof window.EmcCopilotTransport==='function'&&journey)Object.assign(context,await journey.prepareContext());
      if(journey){context.task=currentCompanionTask();context.journey={...context.journey,status:context.task?.status||'complete'};}
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('回复超时'));},75000);});
      const result=await Promise.race([C.reply(message,context,{transport:window.EmcCopilotTransport,signal:controller.signal}),timeout]);
      if(scope!==companionScope())throw new Error('COMPANION_SCOPE_CHANGED');
      const change=result.state?{state:readCompanion(),changed:true,unlocked:result.state.perks.some(id=>!practice.perks.includes(id))}:M.record(practice,message,{level:context.task?.id||'first_order',guided});companionSaveOk=(result.state||window.EmcSession?.isLoggedIn())?true:companionStore.save(change.state);if(!companionSaveOk)toast('伙伴进度暂时无法保存，刷新可能丢失本次变化。');companionFeedback=!result.state&&change.changed?change:null;companionQuote=result.text;
      window.EmcChatMedia?.clear();
      appendChat('assistant',result.text,result.source,result);
      journey?.recordConversation?.(message,result.text,context.task?.id);if(pendingReport?.prompt===message){const report=pendingReport;pendingReport=null;if(report.level===currentCompanionTask()?.id&&result.source==='ai')toast('成果已整理，可在任务卡中点击「提交本关成果」。');else if(result.source!=='ai')toast('报告暂时没能整理完成，可以稍后重试。');}
      window.dispatchEvent(new CustomEvent('emc:companion-reply',{detail:{...result,text:result.text,source:result.source}}));
      if(result.saved_artifact&&journey)void journey.refresh({silent:true});
      if(Array.isArray(result.ui_actions)){
        result.ui_actions.forEach(act=>{if(act?.type==='open_game_card')openMission(act.card_id==='formal_drawer'?'submit':act.card_id==='kit'?'kit':null,act.level_id||null);});
      }
      if(panel==='missions')renderMissionList();if(panel==='companion')renderCompanion();
      if(change.unlocked){audio.play('reward');toast('连问三次有依据的问题 · 本关验证锦囊已解锁');}

      if(homeScene===scene&&npcAvailable()&&speechEpoch===epoch){startConversation();speak(result.text,'reply',C.sourceLabel(result.source));}
    }catch(error){
      if(scope!==companionScope()){toast('账号或经营项目已切换，请重新发起对话。');return;}
      $('copilotInput').value=message;
      if(homeScene===scene&&npcAvailable()&&speechEpoch===epoch)speak('暂时没能接通。消息已保留，可以稍后重试。','reply','连接失败');
      else toast('对话暂时没能接通，输入内容已保留。');
    }finally{clearTimeout(timer);if(replyController===controller)replyController=null;sending=false;window.EmcChatMedia?.busy(false);updateChatAvailability();renderSocialChat();}
  });
  setInterval(()=>{
    const now=performance.now();
    if(bubbleUntil&&now>bubbleUntil){$('npcBubble').hidden=true;bubbleUntil=0;bubbleKind=null;if(document.activeElement!==$('copilotInput')&&!sending)finishConversation();}
    if(!document.hidden&&!panel&&!sending&&!conversation&&!paintDrag&&npcAvailable()&&now-lastReminderAt>35000){lastReminderAt=now;const task=mainTask();speak(companionBrief(currentCompanionTask(),currentCompanionTask()?.status,partnerName()),'reminder');}
  },500);
  function inBackpack(e){const r=$('drawer').getBoundingClientRect();return e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;}
  function cancelPaint(){
    if(!paintDrag)return;
    clearTimeout(paintDrag.timer);const {button,pointerId}=paintDrag;paintDrag=null;
    if(button.hasPointerCapture(pointerId))button.releasePointerCapture(pointerId);
    homeScene?.previewPart(null);homeScene?.clearDecorPreview();if(homeScene)homeScene.controls.enabled=true;
    $('paintGhost').hidden=true;document.body.classList.remove('painting');
    if(panel==='inventory'&&$('bagHint'))$('bagHint').textContent=bagTab==='decor'?'长按物品拖到岛上；拖回背包取消':'长按配色，拖到'+partNames[bagTab]+'；拖回背包取消';
  }
  function movePaint(e){
    const drag=paintDrag;if(!drag||drag.pointerId!==e.pointerId)return;
    if(!drag.active){if(Math.hypot(e.clientX-drag.x,e.clientY-drag.y)>12)cancelPaint();return;}
    e.preventDefault();const ghost=$('paintGhost');ghost.style.left=e.clientX+'px';ghost.style.top=e.clientY+'px';
    const targetName=drag.part==='decor'?'小岛':partNames[drag.part],back=inBackpack(e),isDecor=drag.part==='decor',hit=back?null:(isDecor?homeScene?.decorDrop(e,drag.id):homeScene?.paintHit(e));drag.valid=isDecor?!!hit:hit===drag.part;
    if(isDecor){if(drag.valid)homeScene.previewDecoration(drag.id,hit);else homeScene.clearDecorPreview();}
    homeScene?.previewPart(drag.valid&&drag.part!=='decor'?drag.part:null);ghost.classList.toggle('valid',drag.valid);
    ghost.querySelector('b').textContent=back?'移出背包，拖到'+targetName:drag.valid?'松手'+(isDecor?'摆放装饰':'更换'+targetName):'拖到'+targetName+' · 此处不可放置';
    ghost.style.left=Math.max(ghost.offsetWidth/2+8,Math.min(innerWidth-ghost.offsetWidth/2-8,e.clientX))+'px';
    $('bagHint').textContent=back?'松手取消，不会修改':drag.valid?'绿色区域已选中，松手应用':'拖到对应部位，出现绿色后松手';
  }
  $('panelBody').addEventListener('pointerdown',e=>{
    const button=e.target.closest('[data-paint-part],[data-decor-id]');if(!button||e.button!==0||!homeScene?.presentable||paintDrag)return;if(button.dataset.decorId&&!rewardOwned(button.dataset.decorId))return;viewInventoryItem(button);finishConversation();
    const drag=paintDrag={button,pointerId:e.pointerId,part:button.dataset.paintPart||'decor',id:button.dataset.decorId,color:button.dataset.color||G.DECOR.find(d=>d.id===button.dataset.decorId)?.color,x:e.clientX,y:e.clientY,active:false,valid:false};
    button.setPointerCapture(e.pointerId);
    drag.timer=setTimeout(()=>{if(paintDrag!==drag)return;drag.active=true;audio.play('pick');homeScene.controls.enabled=false;document.body.classList.add('painting');const ghost=$('paintGhost');ghost.hidden=false;ghost.querySelector('span').style.background=drag.color;movePaint(e);},280);
  });
  document.addEventListener('pointermove',movePaint,{passive:false});
  document.addEventListener('pointerup',e=>{
    if(!paintDrag||paintDrag.pointerId!==e.pointerId)return;
    const drag=paintDrag,placement=drag.part==='decor'?homeScene?.decorDrop(e,drag.id):null,apply=drag.active&&!inBackpack(e)&&(drag.part==='decor'?!!placement:homeScene?.paintHit(e)===drag.part);
    cancelPaint();if(!apply){if(drag.active)audio.play('cancel');return;}audio.play('place');
    if(drag.part==='decor'){const previous=game.placements.find(p=>p.id===drag.id);if(previous)Object.assign(previous,placement);else game.placements.push({id:drag.id,...placement});homeScene.sync();const saved=save();renderInventory();toast(saved?'装饰已摆放并保存':'装饰已摆放，保存失败，请重试');return;}
    paintUndo={part:drag.part,color:game[drag.part+'_color']};game[drag.part+'_color']=drag.color;homeScene.sync();const saved=save();renderInventory();toast(saved?partNames[drag.part]+'配色已保存':'配色已应用，保存失败，请重试');
  });
  document.addEventListener('click',e=>{if(selected&&!e.target.closest('#homeCanvas'))homeScene?.select(null);});
  document.addEventListener('pointercancel',e=>{if(paintDrag?.pointerId===e.pointerId)cancelPaint();});
  document.addEventListener('lostpointercapture',e=>{if(paintDrag?.pointerId===e.pointerId)cancelPaint();});
  window.addEventListener('blur',cancelPaint);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelPaint();});
  $('panelBody').addEventListener('focusin',e=>viewInventoryItem(e.target.closest('[data-inventory-key]')));
  $('panelBody').addEventListener('contextmenu',e=>{if(e.target.closest('[data-paint-part],[data-decor-id]'))e.preventDefault();});
  $('themeAuto').onclick=()=>setTheme('auto');$('themeDay').onclick=()=>setTheme('day');$('themeNight').onclick=()=>setTheme('night');$('saveRetry').onclick=save;
  document.addEventListener('emc:scene-skip',()=>{sceneSkipped=true;++homeToken;homeScene?.dispose();homeScene=null;homeStage=0;$('homeCanvas').hidden=true;});
  $('retryScene').onclick=()=>{sceneSkipped=false;homeStage=0;homeReady=syncHome();};
  document.querySelectorAll('[data-panel]').forEach(b=>b.onclick=()=>openPanel(b.dataset.panel));
  document.querySelector('.brand').onclick=e=>{e.preventDefault();closePanel();};
  $('panelBody').addEventListener('input',e=>{const key=e.target.dataset.audioVolume;if(key){audio.set(key,Number(e.target.value)/100);const output=$(key+'Value');if(output)output.textContent=e.target.value+'%';}});
  document.addEventListener('click',e=>{const b=e.target.closest('button');if(b&&!b.disabled&&!b.matches('[data-panel],#closePanel,#continueButton,#sideButton,#submitAnswer,[data-audio-toggle],#copilotSend,#copilotProfile,#npcInteract,#npcTask,[data-companion-action],[data-j-action],[data-j-level],[data-j-remove]'))audio.play('click');});
  window.addEventListener('pagehide',e=>{if(!e.persisted){audio.dispose();juice.dispose();}});
  document.querySelector('.quest-peek').onclick=()=>openPanel('missions');$('missionBackdrop').onclick=closePanel;
  $('closePanel').onclick=closePanel;$('continueButton').onclick=startMain;$('sideButton').onclick=()=>{tab='side';openPanel('quests');};
  $('panelBody').onclick=e=>{
    const b=e.target.closest('button');if(!b)return;viewInventoryItem(b);
    if(b.dataset.accountAction){$(b.dataset.accountAction==='login'?'emcLoginBtn':'emcLogoutBtn')?.click();}
    else if(b.dataset.tab){tab=b.dataset.tab;activeTask=null;feedback=null;renderQuests();}
    else if(b.dataset.task)showTask(b.dataset.task);
    else if(b.dataset.answer!==undefined){answer=Number(b.dataset.answer);feedback=null;renderQuests();}
    else if(b.id==='submitAnswer')submit();
    else if(b.dataset.side){tab='side';openPanel('quests');}
    else if(b.dataset.bagTab){cancelPaint();bagTab=b.dataset.bagTab;renderInventory();}
    else if(b.id==='undoPaint'&&paintUndo){game[paintUndo.part+'_color']=paintUndo.color;paintUndo=null;homeScene?.sync();save();renderInventory();}
    else if(b.dataset.audioToggle){const key=b.dataset.audioToggle;audio.set(key,!audio.state()[key]);audio.play('click');renderSettings();}
    else if(b.dataset.graphicsQuality){game.graphics_quality=b.dataset.graphicsQuality;preferLite=false;sceneSkipped=false;save();homeStage=0;render();}
    else if(b.dataset.themeOption){setTheme(b.dataset.themeOption);renderSettings();}
    else if(b.id==='saveName'){game.shop_name=$('shopNameInput').value.trim().slice(0,12)||'我的小店';const saved=save();render();toast(saved?'店名与招牌已保存':'店名暂存在当前页面，请重试保存');}
    else if(b.id==='exportSave'){
      const blob=new Blob([JSON.stringify(tutorial,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='ecommerce-money-copilot-tutorial.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
  };
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&$('drawer').getAttribute('aria-modal')==='true'){closePanel();return;}
    if(e.key==='Tab'&&$('drawer').getAttribute('aria-modal')==='true'){const nodes=Array.from($('drawer').querySelectorAll('button:not([disabled]),a[href],input,textarea,select')).filter(n=>n.getClientRects().length);if(nodes.length&&e.shiftKey&&document.activeElement===nodes[0]){e.preventDefault();nodes.at(-1).focus();}else if(nodes.length&&!e.shiftKey&&document.activeElement===nodes.at(-1)){e.preventDefault();nodes[0].focus();}}
    if(e.key==='Escape'){if(innerWidth>700&&document.querySelector('.copilot-dock.chat-expanded')){window.EmcChatMedia?.hide();return;}if(document.querySelector('.mobile-chat-open')){$('closeMobileChat').click();return;}if(paintDrag)cancelPaint();else if(!$('npcBubble').hidden){finishConversation();$('copilotInput').blur();}else closePanel();}
    if(selected&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)&&!['INPUT','TEXTAREA'].includes(e.target.tagName)){
      const p=game.placements.find(p=>p.id===selected);if(!p)return;e.preventDefault();p.x=Math.max(-4,Math.min(4,p.x+(e.key==='ArrowLeft'?-.2:e.key==='ArrowRight'?.2:0)));p.z=Math.max(-3.5,Math.min(3.5,p.z+(e.key==='ArrowUp'?-.2:e.key==='ArrowDown'?.2:0)));homeScene?.sync();save();
    }
  });
  window.render_game_to_text=()=>JSON.stringify({mail:mail.state(),mode:'business_journey',companion:{...readCompanion(),source:readCompanion().source||'local-practice',relationship:M.relationship(readCompanion()),feedback:companionFeedback?.assessment||null},journey:journey?.summary(),audio:audio.state(),feedback:juice.state(),theme:theme(),sky:{mode:skyState.mode,phase:skyState.phase,local_hour:skyState.local_hour,sun:skyState.sun,moon:skyState.moon,daylight:skyState.daylight},panel,stage:growthStage()+1,xp:journey?journey.progress().xp:G.xp(game),shop_name:game.shop_name,companion_name:partnerName(),companion_named:game.companion_named,sign_text:homeScene?.shopSign?homeScene.shopName:null,sign_fits:homeScene?.signFits??null,main_completed:journey?journey.progress().levels.filter(l=>l.status==='approved').map(l=>l.id):game.main,side_completed:game.side,inventory_unread:G.unreadInventory(game),current_task:journey?mainTask().id:activeTask?.id||G.current(game)?.id,formal_verification:journey?.progress().certified?'approved':'not_certified',account:{authenticated:window.EmcSession?.isLoggedIn()||false,status:window.EmcSession?.status()||'idle'},editing:false,selected_decoration:selected,selection_visible:homeScene?.selection.visible||false,placements:game.placements,wall_color:game.wall_color,sign_color:game.sign_color,roof_color:game.roof_color,npc:npcState?{visible:npcAvailable(),occluded:npcState.occluded,onscreen:npcState.onscreen,talking:npcState.talking,holding_letter:npcState.holding_letter,model:npcState.model,profile:npcState.profile,behavior:npcState.behavior,motion:npcState.motion,morphs:npcState.morphs,props:npcState.props,mouth:npcState.mouth,position:npcState.position,heading:npcState.heading,screen:npcState.screen}:null,chat:{sending,conversation,history_count:game.npc_chat.length,reply_source:game.npc_chat.filter(row=>row.role==='assistant').at(-1)?.source||'local-guide',bubble:$('npcBubble').hidden?null:$('npcSpeech').textContent},paint_drag:paintDrag?.active?{part:paintDrag.part,id:paintDrag.id||null,color:paintDrag.color,valid:paintDrag.valid}:null,preview_part:homeScene?.previewPartName||null,camera:homeScene?.camera.position.toArray(),decoration_targets:homeScene?.screenTargets()||[],grounding:homeScene?.grounding||null,coordinates:'3D: X left/right, Y up, Z front/back; roof anchor Y relative to shop',scene_status:$('sceneLoader').hidden?'ready':$('sceneLoader').dataset.state,building_level:homeScene?.modelLevel,upgrade:homeScene?.upgradeEffect?.state()||null,model_textures:homeScene?.textureStatus||null,graphics:homeScene?.performanceSummary()||null,model_source:$('scene').dataset.loading?'loading':homeScene?.source||'unavailable',save_status:$('saveStatus').textContent});
  window.shopDecorTargets=id=>homeScene?.decorTargets(id)||[];
  window.shopPaintTargets=()=>homeScene?.paintTargets()||[];
  window.advanceTime=async ms=>{await homeReady;const seconds=Math.max(0,Math.min(60,Number(ms)/1000||0)),steps=Math.max(1,Math.ceil(seconds*60));for(let i=0;i<steps;i++)homeScene?.guide?.update(seconds/steps);homeScene?.controls.update();homeScene?.render(true);};
  if(window.visualViewport){const keyboardLayout=()=>{const offset=innerWidth<=700?Math.max(0,innerHeight-visualViewport.height-visualViewport.offsetTop):0;document.documentElement.style.setProperty('--keyboard-offset',offset+'px');document.body.classList.toggle('keyboard-open',offset>120);};visualViewport.addEventListener('resize',keyboardLayout);visualViewport.addEventListener('scroll',keyboardLayout);keyboardLayout();}
  // 登录只恢复浏览位置；不自动提交任务、不重放经营操作。
  window.toast=toast;
  document.addEventListener('emc:route-restore',e=>{
    e.preventDefault();const view=e.detail.view==='level'?'quests':e.detail.view;
    if(['journey','missions','quests','inventory','collection','settings','history','companion','journal'].includes(view)){openPanel(view);if(view==='journey')journey?.open();}
  });
  document.addEventListener('emc:session-changed',()=>{void journey?.refresh();if(panel==='settings'){const section=$('panelBody').querySelector('.account-settings');if(section)section.outerHTML=accountSettings();}});
  let lastSessionRefresh=Date.now();
  function refreshAccount(){if(!document.hidden&&Date.now()-lastSessionRefresh>30000){lastSessionRefresh=Date.now();window.EmcSession?.getMe({force:true});}}
  document.addEventListener('visibilitychange',refreshAccount);window.addEventListener('focus',refreshAccount);
  window.addEventListener('pageshow',e=>{if(e.persisted)window.EmcSession?.getMe({force:true});});
  journey=window.EmcJourneyUI.create({container:$('panelBody'),isOpen:()=>panel==='journey',shopName:()=>game.shop_name,partnerName:()=>game.companion_name,sound:name=>audio.play(name),celebrate:()=>juice.burst($('panelBody').querySelector('.j-reward-seal')),onProfile:p=>{game.shop_name=p.shop_name;game.companion_name='小商';game.companion_named=true;save();},onPracticeChange:()=>renderJournal(),onUpdate:()=>{if(journey?.summary().project_id)game.shop_name=journey.profile().shop_name;render();},openCompanion:()=>openCompanion(),notify:event=>{const scope=companionScope(),key=scope+':'+event.id;if(eventMessages.has(key))return;eventMessages.set(key,{scope,role:'assistant',text:event.text,source:'local-guide',time:Date.parse(event.time)||Date.now()});renderSocialChat();},ask:text=>{window.EmcOpenCompanionChat(text,{send:true});}});
  render();saveStatus(futureGame?'unsupported':loaded.status);
  window.EmcAccountUI?.start();
})();
