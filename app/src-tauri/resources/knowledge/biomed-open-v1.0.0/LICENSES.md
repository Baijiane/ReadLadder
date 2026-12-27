# biomed-open-v1.0.0 — Licenses, Attribution & Evidence

Generated: 2026-12-26T02:22:00Z

This is the license and attribution notice for the bundled biomedical open-license knowledge pack. It ships with the app and is also listed in the knowledge-pack manifest with a SHA-256 checksum.

## Scope and what is (and is not) included

- The pack contains **24 articles / 96 short excerpts** (21 CC-BY-4.0 articles, 3 CC0-1.0 articles; item counts: {'CC-BY-4.0': 84, 'CC0-1.0': 12}).
- Only short verbatim excerpts (≤1200 characters each), structured Chinese analysis notes and attribution metadata are included. **No full-text XML, PDF or article images are shipped**; the raw XML and OpenAlex snapshots remain in the local build cache and are not part of the installer.
- Every license below was verified at the **article level** from the article XML's `<license>` element in `article-meta` (not inferred from the journal, publisher or a search-result label). The exact license `xlink:href` and the SHA-256 of the fetched XML are recorded as evidence for each article.
- Accepted licenses: CC0-1.0, CC-BY-4.0, CC-BY-3.0 only. NonCommercial, NoDerivatives, ShareAlike or unknown licenses were rejected. **CC BY excerpts remain copyrighted and are not public domain; attribution is required.**
- Excerpts retain the original wording; surrounding punctuation and inline markup may be normalized to plain text. Chinese analysis, argument notes and applicability notes are added teaching material, not claims by the original authors.

## Qualification and its caveats

- Qualification is not based on impact factor alone. Each included article passed: (1) journal tier Q1 under a **SCImago SJR 2025 public-proxy snapshot**; (2) field-normalized citation top 10% (`OpenAlex citation_normalized_percentile.is_in_top_10_percent == true`); (3) article-level CC0/CC BY license; (4) IMRaD structure checked from the JATS XML (`imrad_verified=true`).
- **JCR is not independently verified** (`jcr_independently_verified=false`). The journal-tier evidence is a public SCImago proxy. Only the PLOS Medicine SCImago page was directly browser-observed; the other four journal snapshots and all OpenAlex fields come from search-result/API snapshots, with hashes recorded in the evidence directory.
- This is the **initial verifiable subset**: 24 articles / 96 items, inside the allowed 20–40 / 80–160 band. The product target remains 60–120 articles / 200–400 items. The gap is disclosed, not padded.
- Coverage of moves and sections is partial: only Abstract (85), Introduction (7) and Discussion (4) excerpts are present; methods/results/conclusion excerpts and move M2 are not yet represented. See `manifest.json` coverage and the evidence README.

## Attribution and license evidence (24 articles)

### 1. Contribution of systemic and somatic factors to clinical response and resistance to PD-L1 blockade in urothelial cancer: An exploratory multi-omic analysis

- **Authors:** Alexandra Snyder, Tavi Nathanson, Samuel A. Funt, Arun Ahuja, Jacqueline Buros Novik, Matthew D. Hellmann, Eliza Chang, Bulent Arman Aksoy, Hikmat Al-Ahmadie, Erik Yusko, Marissa Vignali, Sharon Benzeno, Mariel Boyd, Meredith Moran, Gopa Iyer, Harlan S. Robins, Elaine R. Mardis, Taha Merghoub, Jeff Hammerbacher, Jonathan E. Rosenberg, Dean F. Bajorin
- **Source:** *PLOS Medicine* (2017), DOI [10.1371/journal.pmed.1002309](https://doi.org/10.1371/journal.pmed.1002309)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002309
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002309&type=manuscript (XML SHA-256 `c8a79d3f5a246f44a3f93f5ef34e8fa54b13d95f7afe077cfe8e58a773974c28`, license element, retrieved 2026-12-26T01:43:13Z)
- **Attribution:** Alexandra Snyder et al. (2017). Contribution of systemic and somatic factors to clinical response and resistance to PD-L1 blockade in urothelial cancer: An exploratory multi-omic analysis. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002309. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 2. Patterns of Immune Infiltration in Breast Cancer and Their Clinical Implications: A Gene-Expression-Based Retrospective Study

- **Authors:** H. Raza Ali, Leon Chlon, Paul D. P. Pharoah, Florian Markowetz, Carlos Caldas
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1002194](https://doi.org/10.1371/journal.pmed.1002194)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002194
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002194&type=manuscript (XML SHA-256 `1cc6681aad1d65d5ae01a1a664b4acc7ebe73caebeec99d4768742916992f54f`, license element, retrieved 2026-12-26T01:43:16Z)
- **Attribution:** H. Raza Ali et al. (2016). Patterns of Immune Infiltration in Breast Cancer and Their Clinical Implications: A Gene-Expression-Based Retrospective Study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002194. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 3. KDM5 histone demethylases repress immune response via suppression of STING

- **Authors:** Lizhen Wu, Jian Cao, Wesley L. Cai, Sabine M. Lang, John R. Horton, Daniel J. Jansen, Zongzhi Z. Liu, Jocelyn F. Chen, Meiling Zhang, Bryan T. Mott, Katherine Pohida, Ganesha Rai, Stephen C. Kales, Mark J. Henderson, Xin Hu, Ajit Jadhav, David J. Maloney, Anton Simeonov, Shu Zhu, Akiko Iwasaki, Matthew D. Hall, Xiaodong Cheng, Gerald S. Shadel, Qin Yan
- **Source:** *PLOS Biology* (2018), DOI [10.1371/journal.pbio.2006134](https://doi.org/10.1371/journal.pbio.2006134)
- **Article page:** https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.2006134
- **License:** CC0-1.0 — https://creativecommons.org/publicdomain/zero/1.0/
- **License evidence:** https://journals.plos.org/plosbiology/article/file?id=10.1371/journal.pbio.2006134&type=manuscript (XML SHA-256 `99041e022817dcb5d33af48155a0a16f95ef518ce905804ef480c735627a459f`, license element, retrieved 2026-12-26T01:43:19Z)
- **Attribution:** Lizhen Wu et al. (2018). KDM5 histone demethylases repress immune response via suppression of STING. PLOS Biology. https://doi.org/10.1371/journal.pbio.2006134. Licensed under CC0-1.0: https://creativecommons.org/publicdomain/zero/1.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article, free of all copyright, and may be freely reproduced, distributed, transmitted, modified, built upon, or otherwise used by anyone for any lawful purpose. The work is made available under the Creative Commons CC0 public domain dedication.

### 4. Yap suppresses T-cell function and infiltration in the tumor microenvironment

- **Authors:** Eleni Stampouloglou, Nan Cheng, Anthony Federico, Emily Slaby, Stefano Monti, Gregory L. Szeto, Xaralabos Varelas
- **Source:** *PLOS Biology* (2020), DOI [10.1371/journal.pbio.3000591](https://doi.org/10.1371/journal.pbio.3000591)
- **Article page:** https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3000591
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosbiology/article/file?id=10.1371/journal.pbio.3000591&type=manuscript (XML SHA-256 `2a019ca8a9252c20a8f69d67ee43ec3cb0f7b06fec4ef8c7a3dacc16b08c08dc`, license element, retrieved 2026-12-26T01:43:21Z)
- **Attribution:** Eleni Stampouloglou et al. (2020). Yap suppresses T-cell function and infiltration in the tumor microenvironment. PLOS Biology. https://doi.org/10.1371/journal.pbio.3000591. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 5. PD-1/CTLA-4 Blockade Inhibits Epstein-Barr Virus-Induced Lymphoma Growth in a Cord Blood Humanized-Mouse Model

- **Authors:** Shi-Dong Ma, Xuequn Xu, Richard Jones, Henri-Jacques Delecluse, Nicholas A. Zumwalde, Akshat Sharma, Jenny E. Gumperz, Shannon C. Kenney
- **Source:** *PLOS Pathogens* (2016), DOI [10.1371/journal.ppat.1005642](https://doi.org/10.1371/journal.ppat.1005642)
- **Article page:** https://journals.plos.org/plospathogens/article?id=10.1371/journal.ppat.1005642
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plospathogens/article/file?id=10.1371/journal.ppat.1005642&type=manuscript (XML SHA-256 `0602e23b0aab602aab50eaa40a27b2f9542e502087034deb5a7e4024630d8139`, license element, retrieved 2026-12-26T01:43:27Z)
- **Attribution:** Shi-Dong Ma et al. (2016). PD-1/CTLA-4 Blockade Inhibits Epstein-Barr Virus-Induced Lymphoma Growth in a Cord Blood Humanized-Mouse Model. PLOS Pathogens. https://doi.org/10.1371/journal.ppat.1005642. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 6. A fully-virulent retargeted oncolytic HSV armed with IL-12 elicits local immunity and vaccine therapy towards distant tumors

- **Authors:** Valerio Leoni, Andrea Vannini, Valentina Gatta, Julie Rambaldi, Mara Sanapo, Catia Barboni, Anna Zaghini, Patrizia Nanni, Pier-Luigi Lollini, Costanza Casiraghi, Gabriella Campadelli-Fiume
- **Source:** *PLOS Pathogens* (2018), DOI [10.1371/journal.ppat.1007209](https://doi.org/10.1371/journal.ppat.1007209)
- **Article page:** https://journals.plos.org/plospathogens/article?id=10.1371/journal.ppat.1007209
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plospathogens/article/file?id=10.1371/journal.ppat.1007209&type=manuscript (XML SHA-256 `c37b84a985d108e6d3bb7721255eb00d874f294ec9093f8e7b511b60509cca2e`, license element, retrieved 2026-12-26T01:43:33Z)
- **Attribution:** Valerio Leoni et al. (2018). A fully-virulent retargeted oncolytic HSV armed with IL-12 elicits local immunity and vaccine therapy towards distant tumors. PLOS Pathogens. https://doi.org/10.1371/journal.ppat.1007209. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 7. Antibiotic exposure perturbs the gut microbiota and elevates mortality in honeybees

- **Authors:** Kasie Raymann, Zack Shaffer, Nancy A. Moran
- **Source:** *PLOS Biology* (2017), DOI [10.1371/journal.pbio.2001861](https://doi.org/10.1371/journal.pbio.2001861)
- **Article page:** https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.2001861
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosbiology/article/file?id=10.1371/journal.pbio.2001861&type=manuscript (XML SHA-256 `8b57484c37984a7f6d13a293f9e4128d4f65328d816b662e2038d6b23d336232`, license element, retrieved 2026-12-26T01:47:01Z)
- **Attribution:** Kasie Raymann et al. (2017). Antibiotic exposure perturbs the gut microbiota and elevates mortality in honeybees. PLOS Biology. https://doi.org/10.1371/journal.pbio.2001861. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 8. A proteomic atlas of senescence-associated secretomes for aging biomarker development

- **Authors:** Nathan Basisty, Abhijit Kale, Ok Hee Jeon, Chisaka Kuehnemann, Therese Payne, Chirag Rao, Anja Holtz, Samah Shah, Vagisha Sharma, Luigi Ferrucci, Judith Campisi, Birgit Schilling
- **Source:** *PLOS Biology* (2020), DOI [10.1371/journal.pbio.3000599](https://doi.org/10.1371/journal.pbio.3000599)
- **Article page:** https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3000599
- **License:** CC0-1.0 — https://creativecommons.org/publicdomain/zero/1.0/
- **License evidence:** https://journals.plos.org/plosbiology/article/file?id=10.1371/journal.pbio.3000599&type=manuscript (XML SHA-256 `b1ad03a805b7cd7fc44e61811c1fb69dd1996a395e3b49c8268e13f903328245`, license element, retrieved 2026-12-26T01:46:58Z)
- **Attribution:** Nathan Basisty et al. (2020). A proteomic atlas of senescence-associated secretomes for aging biomarker development. PLOS Biology. https://doi.org/10.1371/journal.pbio.3000599. Licensed under CC0-1.0: https://creativecommons.org/publicdomain/zero/1.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article, free of all copyright, and may be freely reproduced, distributed, transmitted, modified, built upon, or otherwise used by anyone for any lawful purpose. The work is made available under the Creative Commons CC0 public domain dedication.

### 9. Accurate De Novo Prediction of Protein Contact Map by Ultra-Deep Learning Model

- **Authors:** Sheng Wang, Siqi Sun, Zhen Li, Renyu Zhang, Jinbo Xu
- **Source:** *PLOS Computational Biology* (2017), DOI [10.1371/journal.pcbi.1005324](https://doi.org/10.1371/journal.pcbi.1005324)
- **Article page:** https://journals.plos.org/ploscompbiol/article?id=10.1371/journal.pcbi.1005324
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/ploscompbiol/article/file?id=10.1371/journal.pcbi.1005324&type=manuscript (XML SHA-256 `2dd6b50abf7453f200ff420072df885f771c73df44cf5b4dfc15c1d2dca4d1a8`, license element, retrieved 2026-12-26T01:43:44Z)
- **Attribution:** Sheng Wang et al. (2017). Accurate De Novo Prediction of Protein Contact Map by Ultra-Deep Learning Model. PLOS Computational Biology. https://doi.org/10.1371/journal.pcbi.1005324. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 10. Proteotoxic Stress Induces Phosphorylation of p62/SQSTM1 by ULK1 to Regulate Selective Autophagic Clearance of Protein Aggregates

- **Authors:** Junghyun Lim, M. Lenard Lachenmayer, Shuai Wu, Wenchao Liu, Mondira Kundu, Rong Wang, Masaaki Komatsu, Young J. Oh, Yanxiang Zhao, Zhenyu Yue
- **Source:** *PLOS Genetics* (2015), DOI [10.1371/journal.pgen.1004987](https://doi.org/10.1371/journal.pgen.1004987)
- **Article page:** https://journals.plos.org/plosgenetics/article?id=10.1371/journal.pgen.1004987
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosgenetics/article/file?id=10.1371/journal.pgen.1004987&type=manuscript (XML SHA-256 `76f7a8f0f953d93df3889c3fc1c9a3d75b2abb08fd4cd67d21c6eba450dac445`, license element, retrieved 2026-12-26T01:47:45Z)
- **Attribution:** Junghyun Lim et al. (2015). Proteotoxic Stress Induces Phosphorylation of p62/SQSTM1 by ULK1 to Regulate Selective Autophagic Clearance of Protein Aggregates. PLOS Genetics. https://doi.org/10.1371/journal.pgen.1004987. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited

### 11. YAP1 Exerts Its Transcriptional Control via TEAD-Mediated Activation of Enhancers

- **Authors:** Claudia Stein, Anaïs Flore Bardet, Guglielmo Roma, Sebastian Bergling, Ieuan Clay, Alexandra Ruchti, Claudia Agarinis, Tobias Schmelzle, Tewis Bouwmeester, Dirk Schübeler, Andreas Bauer
- **Source:** *PLOS Genetics* (2015), DOI [10.1371/journal.pgen.1005465](https://doi.org/10.1371/journal.pgen.1005465)
- **Article page:** https://journals.plos.org/plosgenetics/article?id=10.1371/journal.pgen.1005465
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosgenetics/article/file?id=10.1371/journal.pgen.1005465&type=manuscript (XML SHA-256 `32fa8cb4d4612d1a4723a8c1e43468f2d0117af97c87d49c518b420aba288df0`, license element, retrieved 2026-12-26T01:47:06Z)
- **Attribution:** Claudia Stein et al. (2015). YAP1 Exerts Its Transcriptional Control via TEAD-Mediated Activation of Enhancers. PLOS Genetics. https://doi.org/10.1371/journal.pgen.1005465. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited

### 12. Nuclear m6A reader YTHDC1 regulates alternative polyadenylation and splicing during mouse oocyte development

- **Authors:** Seth D. Kasowitz, Jun Ma, Stephen J. Anderson, N. Adrian Leu, Yang Xu, Brian D. Gregory, Richard M. Schultz, P. Jeremy Wang
- **Source:** *PLOS Genetics* (2018), DOI [10.1371/journal.pgen.1007412](https://doi.org/10.1371/journal.pgen.1007412)
- **Article page:** https://journals.plos.org/plosgenetics/article?id=10.1371/journal.pgen.1007412
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosgenetics/article/file?id=10.1371/journal.pgen.1007412&type=manuscript (XML SHA-256 `394df1ad96dbb908997d70aa40c9566b2944316ee9ce3f20037791c784d65396`, license element, retrieved 2026-12-26T01:47:03Z)
- **Attribution:** Seth D. Kasowitz et al. (2018). Nuclear m6A reader YTHDC1 regulates alternative polyadenylation and splicing during mouse oocyte development. PLOS Genetics. https://doi.org/10.1371/journal.pgen.1007412. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 13. Experimental Treatment with Favipiravir for Ebola Virus Disease (the JIKI Trial): A Historically Controlled, Single-Arm Proof-of-Concept Trial in Guinea

- **Authors:** Daouda Sissoko, Cedric Laouenan, Elin Folkesson, Abdoul-Bing M’Lebing, Abdoul-Habib Beavogui, Sylvain Baize, Alseny-Modet Camara, Piet Maes, Susan Shepherd, Christine Danel, Sara Carazo, Mamoudou N. Conde, Jean-Luc Gala, Géraldine Colin, Hélène Savini, Joseph Akoi Bore, Frederic Le Marcis, Fara Raymond Koundouno, Frédéric Petitjean, Marie-Claire Lamah, Sandra Diederich, Alexis Tounkara, Geertrui Poelart, Emmanuel Berbain, Jean-Michel Dindart, Sophie Duraffour, Annabelle Lefevre, Tamba Leno, Olivier Peyrouset, Léonid Irenge, N’Famara Bangoura, Romain Palich, Julia Hinzmann, Annette Kraus, Thierno Sadou Barry, Sakoba Berette, André Bongono, Mohamed Seto Camara, Valérie Chanfreau Munoz, Lanciné Doumbouya, Souley Harouna, Patient Mumbere Kighoma, Fara Roger Koundouno, Réné Lolamou, Cécé Moriba Loua, Vincent Massala, Kinda Moumouni, Célia Provost, Nenefing Samake, Conde Sekou, Abdoulaye Soumah, Isabelle Arnould, Michel Saa Komano, Lina Gustin, Carlotta Berutto, Diarra Camara, Fodé Saydou Camara, Joliene Colpaert, Léontine Delamou, Lena Jansson, Etienne Kourouma, Maurice Loua, Kristian Malme, Emma Manfrin, André Maomou, Adele Milinouno, Sien Ombelet, Aboubacar Youla Sidiboun, Isabelle Verreckt, Pauline Yombouno, Anne Bocquin, Caroline Carbonnelle, Thierry Carmoi, Pierre Frange, Stéphane Mely, Vinh-Kim Nguyen, Delphine Pannetier, Anne-Marie Taburet, Jean-Marc Treluyer, Jacques Kolie, Raoul Moh, Minerva Cervantes Gonzalez, Eeva Kuisma, Britta Liedigk, Didier Ngabo, Martin Rudolf, Ruth Thom, Romy Kerber, Martin Gabriel, Antonino Di Caro, Roman Wölfel, Jamal Badir, Mostafa Bentahir, Yann Deccache, Catherine Dumont, Jean-François Durant, Karim El Bakkouri, Marie Gasasira Uwamahoro, Benjamin Smits, Nora Toufik, Stéphane Van Cauwenberghe, Khaled Ezzedine, Eric Dortenzio, Louis Pizarro, Aurélie Etienne, Jérémie Guedj, Alexandra Fizet, Eric Barte de Sainte Fare, Bernadette Murgue, Tuan Tran-Minh, Christophe Rapp, Pascal Piguet, Marc Poncin, Bertrand Draguez, Thierry Allaford Duverger, Solenne Barbe, Guillaume Baret, Isabelle Defourny, Miles Carroll, Hervé Raoul, Augustin Augier, Serge P. Eholie, Yazdan Yazdanpanah, Claire Levy-Marchal, Annick Antierrens, Michel Van Herp, Stephan Günther, Xavier de Lamballerie, Sakoba Keïta, France Mentre, Xavier Anglaret, Denis Malvy, JIKI Study Group
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1001967](https://doi.org/10.1371/journal.pmed.1001967)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1001967
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1001967&type=manuscript (XML SHA-256 `f26a746ac534a794883581432cb8a52edf85b2926d36cbc7e506ac91b056b52a`, license element, retrieved 2026-12-26T01:44:03Z)
- **Attribution:** Daouda Sissoko et al. (2016). Experimental Treatment with Favipiravir for Ebola Virus Disease (the JIKI Trial): A Historically Controlled, Single-Arm Proof-of-Concept Trial in Guinea. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1001967. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 14. Effects of Hormone Therapy on Cognition and Mood in Recently Postmenopausal Women: Findings from the Randomized, Controlled KEEPS–Cognitive and Affective Study

- **Authors:** Carey E. Gleason, N. Maritza Dowling, Whitney Wharton, JoAnn E. Manson, Virginia M. Miller, Craig S. Atwood, Eliot A. Brinton, Marcelle I. Cedars, Rogerio A. Lobo, George R. Merriam, Genevieve Neal-Perry, Nanette F. Santoro, Hugh S. Taylor, Dennis M. Black, Matthew J. Budoff, Howard N. Hodis, Frederick Naftolin, S. Mitchell Harman, Sanjay Asthana
- **Source:** *PLOS Medicine* (2015), DOI [10.1371/journal.pmed.1001833](https://doi.org/10.1371/journal.pmed.1001833)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1001833
- **License:** CC0-1.0 — https://creativecommons.org/publicdomain/zero/1.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1001833&type=manuscript (XML SHA-256 `1f03d057fc6174389eb781e035095d1021eb3bb69175a8b82085700bda3d0d9d`, license element, retrieved 2026-12-26T01:44:06Z)
- **Attribution:** Carey E. Gleason et al. (2015). Effects of Hormone Therapy on Cognition and Mood in Recently Postmenopausal Women: Findings from the Randomized, Controlled KEEPS–Cognitive and Affective Study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1001833. Licensed under CC0-1.0: https://creativecommons.org/publicdomain/zero/1.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article, free of all copyright, and may be freely reproduced, distributed, transmitted, modified, built upon, or otherwise used by anyone for any lawful purpose. The work is made available under the Creative Commons CC0 public domain dedication

### 15. Initiating Antiretroviral Therapy for HIV at a Patient’s First Clinic Visit: The RapIT Randomized Controlled Trial

- **Authors:** Sydney Rosen, Mhairi Maskew, Matthew P. Fox, Cynthia Nyoni, Constance Mongwenyana, Given Malete, Ian Sanne, Dorah Bokaba, Celeste Sauls, Julia Rohr, Lawrence Long
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1002015](https://doi.org/10.1371/journal.pmed.1002015)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002015
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002015&type=manuscript (XML SHA-256 `65a0b92390df96878eff3aae42fe96550488a79087d3d4aa5d23f618febd9e0a`, license element, retrieved 2026-12-26T01:44:09Z)
- **Attribution:** Sydney Rosen et al. (2016). Initiating Antiretroviral Therapy for HIV at a Patient’s First Clinic Visit: The RapIT Randomized Controlled Trial. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002015. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 16. A Novel Brief Therapy for Patients Who Attempt Suicide: A 24-months Follow-Up Randomized Controlled Study of the Attempted Suicide Short Intervention Program (ASSIP)

- **Authors:** Anja Gysin-Maillart, Simon Schwab, Leila Soravia, Millie Megert, Konrad Michel
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1001968](https://doi.org/10.1371/journal.pmed.1001968)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1001968
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1001968&type=manuscript (XML SHA-256 `c8d1aa91a5cb67586b152b35fbbf35fe56c4135cf5503cf3aab1555b12bbbc26`, license element, retrieved 2026-12-26T01:44:12Z)
- **Attribution:** Anja Gysin-Maillart et al. (2016). A Novel Brief Therapy for Patients Who Attempt Suicide: A 24-months Follow-Up Randomized Controlled Study of the Attempted Suicide Short Intervention Program (ASSIP). PLOS Medicine. https://doi.org/10.1371/journal.pmed.1001968. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 17. Impact of person-centred care training and person-centred activities on quality of life, agitation, and antipsychotic use in people with dementia living in nursing homes: A cluster-randomised controlled trial

- **Authors:** Clive Ballard, Anne Corbett, Martin Orrell, Gareth Williams, Esme Moniz-Cook, Renee Romeo, Bob Woods, Lucy Garrod, Ingelin Testad, Barbara Woodward-Carlton, Jennifer Wenborn, Martin Knapp, Jane Fossey
- **Source:** *PLOS Medicine* (2018), DOI [10.1371/journal.pmed.1002500](https://doi.org/10.1371/journal.pmed.1002500)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002500
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002500&type=manuscript (XML SHA-256 `72529eb45b7d0621e6903a29813ccba6251b8b32b57edd1ae9167c166a81c934`, license element, retrieved 2026-12-26T01:44:15Z)
- **Attribution:** Clive Ballard et al. (2018). Impact of person-centred care training and person-centred activities on quality of life, agitation, and antipsychotic use in people with dementia living in nursing homes: A cluster-randomised controlled trial. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002500. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 18. Deep learning for lung cancer prognostication: A retrospective multi-cohort radiomics study

- **Authors:** Ahmed Hosny, Chintan Parmar, Thibaud P. Coroller, Patrick Grossmann, Roman Zeleznik, Avnish Kumar, Johan Bussink, Robert J. Gillies, Raymond H. Mak, Hugo J. W. L. Aerts
- **Source:** *PLOS Medicine* (2018), DOI [10.1371/journal.pmed.1002711](https://doi.org/10.1371/journal.pmed.1002711)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002711
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002711&type=manuscript (XML SHA-256 `70a62fd434ce75a0404d194ddd4587cc95da77a2446c953f9d5ddce4550eef03`, license element, retrieved 2026-12-26T01:44:18Z)
- **Attribution:** Ahmed Hosny et al. (2018). Deep learning for lung cancer prognostication: A retrospective multi-cohort radiomics study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002711. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 19. Risk Factors for Childhood Stunting in 137 Developing Countries: A Comparative Risk Assessment Analysis at Global, Regional, and Country Levels

- **Authors:** Goodarz Danaei, Kathryn G. Andrews, Christopher R. Sudfeld, Günther Fink, Dana Charles McCoy, Evan Peet, Ayesha Sania, Mary C. Smith Fawzi, Majid Ezzati, Wafaie W. Fawzi
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1002164](https://doi.org/10.1371/journal.pmed.1002164)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002164
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002164&type=manuscript (XML SHA-256 `a19242bd0819a25890d8946053d648d71e1104c6b4fad3b841a6e1f12429cf4a`, license element, retrieved 2026-12-26T01:44:23Z)
- **Attribution:** Goodarz Danaei et al. (2016). Risk Factors for Childhood Stunting in 137 Developing Countries: A Comparative Risk Assessment Analysis at Global, Regional, and Country Levels. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002164. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 20. Artificial sweeteners and cancer risk: Results from the NutriNet-Santé population-based cohort study

- **Authors:** Charlotte Debras, Eloi Chazelas, Bernard Srour, Nathalie Druesne-Pecollo, Younes Esseddik, Fabien Szabo de Edelenyi, Cédric Agaësse, Alexandre De Sa, Rebecca Lutchia, Stéphane Gigandet, Inge Huybrechts, Chantal Julia, Emmanuelle Kesse-Guyot, Benjamin Allès, Valentina A. Andreeva, Pilar Galan, Serge Hercberg, Mélanie Deschasaux-Tanguy, Mathilde Touvier
- **Source:** *PLOS Medicine* (2022), DOI [10.1371/journal.pmed.1003950](https://doi.org/10.1371/journal.pmed.1003950)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1003950
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1003950&type=manuscript (XML SHA-256 `4aa31d6c7a0e3c77700e8b599b56043701c1521ad796eb9bda4e42c1c8ce5938`, license element, retrieved 2026-12-26T01:44:26Z)
- **Attribution:** Charlotte Debras et al. (2022). Artificial sweeteners and cancer risk: Results from the NutriNet-Santé population-based cohort study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1003950. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 21. An evaluation of Chile’s Law of Food Labeling and Advertising on sugar-sweetened beverage purchases from 2015 to 2017: A before-and-after study

- **Authors:** Lindsey Smith Taillie, Marcela Reyes, M. Arantxa Colchero, Barry Popkin, Camila Corvalán
- **Source:** *PLOS Medicine* (2020), DOI [10.1371/journal.pmed.1003015](https://doi.org/10.1371/journal.pmed.1003015)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1003015
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1003015&type=manuscript (XML SHA-256 `f2070835c08c15935c96e01332e2ce9ce37423738f2238f5a79874d0b86a5fa6`, license element, retrieved 2026-12-26T01:44:31Z)
- **Attribution:** Lindsey Smith Taillie et al. (2020). An evaluation of Chile’s Law of Food Labeling and Advertising on sugar-sweetened beverage purchases from 2015 to 2017: A before-and-after study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1003015. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 22. Plant-Based Dietary Patterns and Incidence of Type 2 Diabetes in US Men and Women: Results from Three Prospective Cohort Studies

- **Authors:** Ambika Satija, Shilpa N. Bhupathiraju, Eric B. Rimm, Donna Spiegelman, Stephanie E. Chiuve, Lea Borgi, Walter C. Willett, JoAnn E. Manson, Qi Sun, Frank B. Hu
- **Source:** *PLOS Medicine* (2016), DOI [10.1371/journal.pmed.1002039](https://doi.org/10.1371/journal.pmed.1002039)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002039
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002039&type=manuscript (XML SHA-256 `a719871cf311dfc72127ccb8fe0cfc87fe8ef1b82b6d8a033b9c3e3a4a37c2a0`, license element, retrieved 2026-12-26T01:46:44Z)
- **Attribution:** Ambika Satija et al. (2016). Plant-Based Dietary Patterns and Incidence of Type 2 Diabetes in US Men and Women: Results from Three Prospective Cohort Studies. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002039. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 23. Gabapentin, opioids, and the risk of opioid-related death: A population-based nested case–control study

- **Authors:** Tara Gomes, David N. Juurlink, Tony Antoniou, Muhammad M. Mamdani, J. Michael Paterson, Wim van den Brink
- **Source:** *PLOS Medicine* (2017), DOI [10.1371/journal.pmed.1002396](https://doi.org/10.1371/journal.pmed.1002396)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1002396
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1002396&type=manuscript (XML SHA-256 `ee61df5f1bcc04ba51adb0db6dd50464a0a4182c2abc2521be68e95421eb3cc4`, license element, retrieved 2026-12-26T01:46:47Z)
- **Attribution:** Tara Gomes et al. (2017). Gabapentin, opioids, and the risk of opioid-related death: A population-based nested case–control study. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1002396. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

### 24. Evaluating the relationship between circulating lipoprotein lipids and apolipoproteins with risk of coronary heart disease: A multivariable Mendelian randomisation analysis

- **Authors:** Tom G. Richardson, Eleanor Sanderson, Tom M. Palmer, Mika Ala-Korpela, Brian A. Ference, George Davey Smith, Michael V. Holmes
- **Source:** *PLOS Medicine* (2020), DOI [10.1371/journal.pmed.1003062](https://doi.org/10.1371/journal.pmed.1003062)
- **Article page:** https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.1003062
- **License:** CC-BY-4.0 — https://creativecommons.org/licenses/by/4.0/
- **License evidence:** https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.1003062&type=manuscript (XML SHA-256 `78942fdd5e1f60a1b04ca8ba30f4f29d0bd39317fa930f8d0f88158f417bf635`, license element, retrieved 2026-12-26T01:46:55Z)
- **Attribution:** Tom G. Richardson et al. (2020). Evaluating the relationship between circulating lipoprotein lipids and apolipoproteins with risk of coronary heart disease: A multivariable Mendelian randomisation analysis. PLOS Medicine. https://doi.org/10.1371/journal.pmed.1003062. Licensed under CC-BY-4.0: https://creativecommons.org/licenses/by/4.0/.
- **Items:** 4 excerpt(s) in this pack
- **License statement (from XML):** This is an open access article distributed under the terms of the Creative Commons Attribution License, which permits unrestricted use, distribution, and reproduction in any medium, provided the original author and source are credited.

## How to verify

- Run `python app/scripts/knowledge/build_pack.py --verify-only` from the workspace root (after the cache exists) or run the backend evidence binary `p8-v03-evidence` for the in-app seeded rows and embedded pack.
- Manifest checksums and byte sizes are in `manifest.json`; the acquisition audit, screening table, per-article license evidence and journal-tier snapshots are under `docs/evidence/v0.3-first-delivery/knowledge-acquisition/`.
- Every exported profile archive includes the knowledge metadata rows and this attribution/license data; see the v0.3 report for export/restore evidence.

## Removal and reuse

- Users can disable any built-in item in the Knowledge view; disabling changes eligibility only and never deletes the pack or attribution record.
- Reuse of CC BY excerpts must keep the attribution and license link above. CC0 items are dedicated to the public domain to the extent permitted by law.

