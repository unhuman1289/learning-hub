import { expect,test } from '@playwright/test';
import { mkdir,writeFile } from 'node:fs/promises';
import { deskReady,openBook } from './room.mjs';

test('capture notebook ribbon paint and surrounding geometry', async ({page},info)=>{
  const output=process.env.PROFILE_RIBBON_RECEIPTS;
  test.skip(!output,'Visual receipt output directory not requested');
  await mkdir(output,{recursive:true});
  await page.goto('/');
  await page.getByRole('button',{name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Sổ Đức thử');
  for(const [width,height] of [[320,700],[1366,940]]){
    await page.setViewportSize({width,height});
    for(const tab of ['Bài học','Giáo án']){
      await page.getByRole('navigation',{name:'Trang trong sổ'}).getByRole('link',{name:tab,exact:true}).click();
      if(tab==='Giáo án') await expect(page.getByRole('heading',{name:'Các bước học'})).toBeVisible();
      const ribbon=page.locator('.lh-folio-ribbon');
      const geometry=await ribbon.evaluate(el=>{
        const folio=el.closest('.lh-folio');
        const around=folio.querySelector('section[aria-label="Giáo án"],.lh-folio-primary');
        const style=getComputedStyle(el);
        function box(n){if(!n)return null;const {x,y,width,height}=n.getBoundingClientRect();return {x,y,width,height};}
        let anchor=box(around);
        if(anchor)delete anchor.height;
        return {ribbon:box(el),anchor,paint:style.backgroundImage,clip:style.clipPath};
      });
      const base=output+'/'+info.project.name+'-'+width+'-'+(tab==='Bài học'?'lesson':'plan');
      await writeFile(base+'.json',JSON.stringify(geometry));
      await ribbon.screenshot({path:base+'.png',animations:'disabled'});
    }
  }
});
