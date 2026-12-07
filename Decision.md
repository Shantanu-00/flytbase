flytbase has made a os for drones and for enterprise drone operation 
then my takes are that drones dont run 24/7 so it must be running on scheduled cycles and triggers [both automated and manual ones] they also may have handled the particular in between crossing edge case as well when a scheduled operation is being performed and then suddenly a manual or automated trigger is ran either by a backup drone or decision gateway to go there now or after that is. 

so what the assignments has give are 2 complete cases we have to implement 
Which i think is to be interpreted in this way-
a dashboard that will have a chat window which also act as a search bar as well then 3 buttons one for the ford simulation [two points of the day one in lunch and other at night or as such ] and the other is a human loitering around a specific area at a specific time  alarm as well 
and one will be reset simulation button 
the system should show everything in real time as well so a real time reasoning logs tool calls and stuff like that on the screen as well 
along with that frame pulling up on the screen 

vercel is what i am aiming for to deploy 
The demo clips are recorded separately and placed in public/clips/ (ford-lunch.mp4, ford-night.mp4; midnight-loitering.mp4 pending).
we send the telementry and the video together 
Telemetry will have a  time stamp location zone altitude 
the video feed will be the demo one we have 

the system will inject these in now the system will be doing frame by frame seperation of the video where a vlm or yolo like that will be looking at the video and when it spots anomaly raises alarm 
it should be 1 fps i think analysing 
how it should work is that our agent will take the input of the clips and then based on that it will write things down of the frame details and then based on its analysis of multiple vlm over rolling context for a single clip and a seperate context for another one 
it should be vlm only i think for now we will experiment later on 

deployed on vercel 
agent running on backend next js will work fine as well 
the window should be made as such as well 

you have to work on this i will keep on updating this as well further as i think or see things we can use that is 

