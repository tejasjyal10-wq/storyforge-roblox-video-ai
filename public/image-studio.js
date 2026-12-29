"use strict";
const $=id=>document.getElementById(id);
let currentImageUrl="";
async function request(url,options={}){const response=await fetch(url,{headers:{"Content-Type":"application/json"},...options});const data=await response.json().catch(()=>({error:"Unexpected server response."}));if(!response.ok)throw new Error(data.error||"Request failed.");return data;}
$("generate").onclick=async()=>{
 const prompt=$("prompt").value.trim();if(!prompt){$("prompt").focus();$("status").textContent="Enter a prompt first.";return;}
 const button=$("generate");button.disabled=true;button.textContent="GENERATING…";$("status").classList.remove("ok");$("status").textContent="Sending your prompt to the image model. This may take a little while.";
 $("resultActions").hidden=true;$("resultTag").textContent="GENERATING";
 try{
  const result=await request("/api/continuity/generate",{method:"POST",body:JSON.stringify({prompt,style:$("style").value,aspectRatio:$("ratio").value})});
  currentImageUrl=result.imageUrl;
  $("preview").innerHTML="";const image=document.createElement("img");image.src=currentImageUrl;image.alt="Generated image";image.onload=()=>{$("status").textContent="Image generated successfully.";};image.onerror=()=>{$("status").textContent="The image was generated, but the preview could not be loaded. Try opening the original.";};$("preview").append(image);
  $("openImage").href=currentImageUrl;$("resultActions").hidden=false;$("resultTag").textContent="IMAGE READY";$("status").classList.add("ok");
 }catch(error){$("status").textContent=error.message;$("resultTag").textContent="GENERATION FAILED";}
 finally{button.disabled=false;button.textContent="GENERATE IMAGE";}
};
$("saveAsset").onclick=async()=>{
 if(!currentImageUrl)return;const button=$("saveAsset");button.disabled=true;button.textContent="SAVING…";
 try{await request("/api/library/assets",{method:"POST",body:JSON.stringify({name:"Generated image "+new Date().toLocaleString(),asset_type:"image",description:"Created in StoryForge Image Studio.",file_url:currentImageUrl})});$("status").textContent="Saved to Storage & Asset Library."; $("status").classList.add("ok");button.textContent="SAVED TO LIBRARY";}
 catch(error){$("status").textContent="Could not save asset: "+error.message;button.disabled=false;button.textContent="SAVE TO ASSET LIBRARY";}
};